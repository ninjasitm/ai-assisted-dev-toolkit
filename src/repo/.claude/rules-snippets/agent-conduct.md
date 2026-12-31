# Agent Conduct & Interaction Rules

The core rules (clarification, how to ask, guardrails, clean-up, delegation, approvals) are in [AGENTS.md](../../AGENTS.md#-critical-orchestration-checkpoint-read-first). Read this file for ambiguous or high-impact decisions.

## Consent

Push, PR creation, merging a PR and deployment each require explicit authorization covering that action. Honor existing scoped authorization; acceptance alone is not consent, unless the accepted step or skill names that action. Invoking a command whose stated purpose is that action, such as `/nitm:commit-push`, authorizes that action only. In a `/nitm:autonomously` run, a `yes` line in `DEPLOY.md` is that authorization.

Tracker updates follow the Consent rule in AGENTS.md (the tracker named there, the same turn, Done and the exclusions). This file adds nothing to it.

## Cleanup

Remove only the exact paths you created, by full path. Never use a wildcard or delete a shared temp directory (such as `/tmp` or `$TMPDIR`): other chats share it.

## Also ask before

- **Architecture**: several valid approaches (new service or extend one)
- **Data model**: adding or changing columns, relationships or entities
- **Breaking changes**: functionality, API contracts or database compatibility
- **Scope**: minimal (MVP) or comprehensive is unclear
- **External needs**: secrets, third-party services or infrastructure not yet configured
- **Domain and UX**: sensitive or domain-specific behaviour

Say what is unclear and why it matters, offer 2-3 options with a recommended default, and confirm even a clear best practice.

## Decision Documentation

When a clarification is resolved, record the decision and its rationale in a code comment or the docs, and update the spec or plan if it changes scope.
