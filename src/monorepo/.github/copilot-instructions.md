# Copilot Instructions — {{PROJECT_NAME}} Monorepo

## Project Overview

- **Type:** Monorepo
- **Package Manager:** {{PACKAGE_MANAGER}}
- **Apps:** `apps/{{APP_NAME_1}}/`, `apps/{{APP_NAME_2}}/`
- **Packages:** `packages/{{PACKAGE_NAME_1}}/`, `packages/{{PACKAGE_NAME_2}}/`, `packages/config/`

## Orientation to recent work

Before any non-trivial task, load and follow the `orient-to-recent-work` skill to orient to recent project activity. Skip for trivial fixes: typos, version bumps, isolated docs updates, mechanical refactors with a known target.

## Where the rules are

- [AGENTS.md](../AGENTS.md) - project context, agent conduct and delegation
- `.github/instructions/` - topic rules, each pointing to `.claude/rules-snippets/`
- [apps/{{APP_NAME_1}}/AGENTS.md](../apps/{{APP_NAME_1}}/AGENTS.md) - App-specific patterns
- [apps/{{APP_NAME_2}}/AGENTS.md](../apps/{{APP_NAME_2}}/AGENTS.md) - App-specific patterns

## Ponytail, lazy senior dev mode

Pick the simplest solution that works: [full rule](../.claude/rules-snippets/ponytail.md).
