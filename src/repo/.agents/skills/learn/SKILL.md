---
name: learn
description: "Opt-in, advisory learning step for a verifiably merged Factory job. Needs durable merge evidence and a current APPROVE, and proposes at most one candidate: no change, one short project memory entry, or a small diff to an existing doc or skill. Writes one redacted learn.md in the job folder; never edits project files, memory, skills or job state, and never commits, pushes, or publishes."
---

# Learn

Look back at one finished Factory job and ask whether something it verified is worth keeping. The default answer is no change. Learn is advice: it never changes a stage, verdict, approval, QA record, merged diff, worktree, or config.

Design inspiration, not copied text: lee-to/ai-factory `skills/aif-evolve/SKILL.md` at commit `647f47cd0fe64b1968e335dda1ce7ca4a46fe379` (https://github.com/lee-to/ai-factory/blob/647f47cd0fe64b1968e335dda1ce7ca4a46fe379/skills/aif-evolve/SKILL.md) and pskoett/pskoett-ai-skills `skills/self-improvement/SKILL.md` at commit `878b0e48bca74849c6219815882e75e60cfa2b72` (https://github.com/pskoett/pskoett-ai-skills/blob/878b0e48bca74849c6219815882e75e60cfa2b72/skills/self-improvement/SKILL.md). Neither is vendored or required, so there is no upstream license dependency.

## When it runs

- **Opt-in, Factory only:** `job.json` has `"learn": true`. Absent or any other value is off.
- **Verified merge required:** the job's `merge` record must show a completed merge: `mode: local` with `commit: <sha>`, the post-merge commit of the `--no-ff` merge, or `mode: push-mr` with `state: MERGED` and `merge.mr` exactly equal to the job's recorded `mr` URL. A Forge merge commit is optional and irrelevant there. The stage `merged` alone is never proof. A merge proves only that the merge happened. It is never the identity of the reviewed work.
- **Current approval:** The final `decision.md` must start with `VERDICT: APPROVE` or `APPROVE`. Skip a job still awaiting approval or merge, an `abandoned` job, a job that needs a human, and one whose current decision is `ESCALATE` or has been superseded. A job repaired after an escalation may learn from its later merge once that merge has a fresh verified `APPROVE`.
- **Manual use:** Naming a job is not proof. It needs the same verified merge record and current `APPROVE`. Without them, skip. Do not invent commands, checkouts, or paths to look for them. The report goes to chat unless the operator asks for the file.

**Missing report recovery:** an opted-in, merged job that meets these and has no `learn.md` may run Learn to write only that report. It does not redo the merge, fetch, run tests, reset, or change the worktree. It follows the current `decision.md`, not an older one.

## Input (read only)

- `job.json`: the `merge` record and `learn` key. `decision.md`: the current `APPROVE` and its round.
- `qa.md`, and the human's QA answer in `build.md`.
- The accepted artifacts (`spec.md`, `plan.md`, `tasks.md` when present), and only the source paths relevant to a candidate.
- Relevant guidance: `AGENTS.md`, project docs, the skills the job used, and approved project memory.
- Retro: `round-<R>/retro-<D>.md` is used only when it provably matches the current acceptance basis. Its first line names the decision type (`APPROVE` or `ESCALATE`) and round `R`, and its reviewed or tested input identity equals the identity the current `decision.md` records for that same round and decision type. Compare only those recorded identities. Never use `merge.commit`, or any merge commit, as retro identity. With no matching acceptance basis, omit retro, say so in the report, and keep the narrower evidence. The optional `retro` skill writes that report when available. Learn never reruns retro, and a missing or stale retro is not a reason to skip.

Never read raw transcripts, session logs, shell output, stdout, environment files, credentials, global configuration, another project's data, or the tracker. Make no network call. Run no test, lint, build, git, or tracker command. Do not publish.

Name a missing or unreadable input in the report and continue. If no current `APPROVE` or verified merge record can be confirmed, write nothing and say `Learn skipped: <reason>` in chat.

## Candidates

A candidate needs evidence the job itself verified: a passing review, a passing QA check, or a human answer in `build.md`. Claims in the builder's prose alone are not evidence. It must be either a recurring verified pattern (the same friction or fix in two or more places in the job's artifacts) or an important verified durable convention that current code or docs confirm and nothing records yet.

Recommend nothing when the evidence is:

- **One-off:** no reason to recur.
- **Duplicate:** existing guidance says it; cite that.
- **Stale:** the merged change replaced what it describes.

Keep one candidate per run; prefer none over a weak one.

Each run has exactly one outcome and at most one candidate:

1. **`none`**: no change; say which evidence was one-off, duplicate, or stale.
2. **`memory`**: one short project memory entry.
3. **`diff`**: a small targeted diff to an existing canonical doc or skill, with exact path and changed lines.

Prefer the existing canonical guidance file that owns the topic; use memory only when none fits.

## Memory target

Memory is a short list of notes, not authority: it never overrides `AGENTS.md`, a skill, or a rule. Use the project's canonical memory file if it has one; otherwise propose `docs/agent-memory.md`, which is created only after the operator approves the exact patch and is never scaffolded in advance. Later relevant jobs read the canonical file, or `docs/agent-memory.md` only when that file exists. One line per entry:

```
- <one fact or rule>. Source: <job id>/<artifact>. Recheck: <command or file that confirms it>. Added: <YYYY-MM-DD>.
```

## Redaction

Replace every secret, token, password, key, credential, connection string, personal email address or name, and internal host with `[redacted]`. Quote no more than the line that shows the problem. Never copy a value that looks like a secret.

## Output

One file, `factory/jobs/<id>/learn.md`, in the job folder ignored by git. It is the only write, on the default path and in recovery, and is never read as a verdict. For `none`, record inputs, retro status and reason, with no candidate line.

```
# Learn: <job id>
Decision: APPROVE, round <R>
Merge: <local <merge.commit> | push-mr MERGED <merge.mr>>
Inputs: <each file read>
Missing inputs: <none, or the list>
Retro: used | omitted (<reason>)
Outcome: none | memory | diff

Candidate: [memory | diff] <one-line summary>. Evidence: <artifact:heading, redacted>. Target: <exact path>. Change: <entry or small diff>. Check: <how to verify> expected <result>. Counterexample: <case or none>. Status: proposed.
```

## Approval and guardrails

Learn never applies its own proposal. The operator reviews the exact patch in a separate, later task. Approval covers only that exact text and target; any change needs a new one. That task applies it. Commit and push are separate decisions.

Write nothing except `learn.md` in the job folder, and never silently, even when the operator enabled Learn. Create no other files. Never edit `AGENTS.md`, skills, docs, memory, `job.json`, the merge, the merged diff, QA, decisions, approvals, worktrees, branches, or global or user config.
