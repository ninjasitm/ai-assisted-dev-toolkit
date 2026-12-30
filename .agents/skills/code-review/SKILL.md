---
name: code-review
description: Use for requesting or doing a code review - after completing a task, batch or major feature, before merging, when stuck, before refactoring, after a complex bug fix, when running /nitm:review or /nitm:review-pr, or when a reviewer needs scope and requirements rules for a change set (staged, unstaged or new files, a branch range, or a PR diff)
---

In a monorepo, identify each affected app or package, read its applicable `AGENTS.md` alongside the root context, and use scoped test commands. For app-specific work, use `apps/<app>/docs/features/` (substitute the actual app name); follow project conventions for packages and cross-app work.

# Code Review

## Requesting a review

**Required:** after each task in subagent-driven development, after each batch (3 tasks) when executing plans, after a major feature, and before merging to main. Also useful when stuck, before refactoring and after a complex bug fix. Never skip it because the change is simple.

A fresh reviewer that did not write the change catches what the author can't; reviewing your own work doesn't count.

1. Name the scope: `BASE_SHA` (the commit before the work, such as `git rev-parse HEAD~1` or `origin/main`), `HEAD_SHA` (`git rev-parse HEAD`), and this work's untracked files. Uncommitted work is part of the scope: the SHA range alone misses it.
2. Dispatch a reviewer subagent with [code-reviewer.md](code-reviewer.md), filled in.
3. Fix Critical issues immediately and Important ones before proceeding; note Minor ones. If the reviewer is wrong, push back with code or tests that show it (`receiving-code-review` covers feedback you receive).

## Doing a review

Read-only review of one named scope, judged on two lenses. It reports findings. It does not edit, stage, commit, push, reply to threads, or approve.

_Attribution: the two-lens split (project standards, requirements fit) is adapted from mattpocock/skills (MIT), `skills/engineering/code-review/SKILL.md` at commit `d65391149dbb5fe76478e76fa8d5122b2aa5a70e`. No text is copied._

## 1. Resolve scope first

Review exactly one scope and name it in the report. Never default to the whole working tree.

| Invocation                              | Scope                                                                                    |
| --------------------------------------- | ---------------------------------------------------------------------------------------- |
| Explicit paths, feature, or file list   | Only those files, with the diff for those files                                          |
| `/nitm:review` with no argument              | Relevant local changes (below)                                                           |
| `/nitm:review-pr <number or URL>`            | The PR's own diff, base to head, as the PR host reports it (below)                       |

**Local changes.** Collect three states and keep them separate:

- Staged: `git diff --cached` (and `--stat`).
- Unstaged: `git diff`.
- New: `git ls-files --others --exclude-standard`, read directly.

A file can be staged and then edited again. `git diff` then shows only the later edit and hides the staged change. So always read `git diff --cached` for staged files, and label each finding `staged` or `unstaged`.

**Relevance.** Include a dirty file only if it is in the explicit scope or was produced by this session's work. List unrelated dirty files as skipped with the reason. If the relevant set is unclear, list the candidates and ask the user which to include before reviewing.

**Committed range.** When the user names a base or asks for a branch review, use `git diff <base>...HEAD`. Reuse the base and head SHA rule in `review.md` (Load Context). Do not add a second diff method.

**PR diff.** Take the diff from the PR host for the PR's base and head. Do not use the local working tree or local branch. If the diff cannot be fetched, stop and report that. Do not substitute a local diff. Comment retrieval and thread handling stay in `review-pr.md`.

## 2. Establish the requirements source

Use the first that applies:

1. Requirements supplied in the request: quoted or linked acceptance criteria, or an explicit goal statement.
2. Fallback only: a recognized, project-linked approved artifact (a spec or plan that the request, PR description, or linked issue points to and the project marks as approved). Do not guess artifact paths.

A bare command argument (`/nitm:review this`), a generic title (`fix stuff`, `WIP`), or a branch name is not a requirement. A draft is not a source. If neither applies, the requirements lens is **not assessed**. Say so. Never write "pass" for an unassessed lens.

## 3. Review through two lenses

**Project standards.** Check against `AGENTS.md`, the rules snippets, the categories in `review.md`, and nearby code. Judge by the project's existing patterns, not personal taste.

**Requirements fit** (only when a source was established):

- **Missed:** a stated requirement with no implementation or test.
- **Misimplemented:** the change contradicts the source.
- **Scope creep:** a change that no requirement traces to. Report it for the user to decide. It is not an automatic failure.

Use the severities from `review.md` (Critical, Important, Minor). A requirements gap is a finding at one of those severities. It is not a veto, a new approval step, or an extra review round.

## 4. Report

Use the report format in `review.md`. Its Lenses block is the single canonical format: fill its fields (scope, skipped, project standards, requirements fit, requirements source). Do not add a second Lenses block here.

## Rules

- Read-only. No edits, staging, commits, pushes, or thread replies from this skill.
- Dispatch separate read-only reviewers only where the calling workflow already does (the orchestrator checkpoint in `review.md`). Do not add reviewers.
- Keep the calling workflow's verdict and handoffs unchanged.
- No tracker, auth, or bootstrap is needed for local review. For PR review, use the calling workflow's existing fallbacks.
