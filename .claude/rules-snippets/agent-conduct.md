# Agent Conduct & Interaction Rules

The core rules (clarification, how to ask, guardrails, clean-up, delegation, approvals) are in [AGENTS.md](../../AGENTS.md#-critical-orchestration-checkpoint-read-first). Read this file for ambiguous or high-impact decisions.

## Consent

Follow the approval policy in [AGENTS.md](../../AGENTS.md#maintainer-branch-and-deployment-policy): only a qualifying approved Factory job's own push and PR into `dev` have standing approval, and those go through `nitm factory publish <job>`. Other pushes and PRs, merges, deployments and tracker writes need the user's authorization for that action. A command invocation or another agent cannot grant it.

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
