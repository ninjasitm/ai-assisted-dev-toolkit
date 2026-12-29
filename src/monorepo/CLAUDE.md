# {{PROJECT_NAME}}

@AGENTS.md

## Commands

- Install: `{{INSTALL_COMMAND}}`
- Dev: `{{DEV_COMMAND}}`
- Build: `{{BUILD_COMMAND}}`
- Test: `{{TEST_COMMAND}}`
- Lint: `{{LINT_COMMAND}}`

## Stack

- {{LANGUAGE}} with {{FRAMEWORK}}
- Database: {{DATABASE}}
- Testing: {{TEST_FRAMEWORK}}
- Build system: {{BUILD_SYSTEM}}
- Package manager: {{PACKAGE_MANAGER}}

## Apps

- `{{APP_DIR}}/{{APP_NAME_1}}` — {{APP_1_DESCRIPTION}} ({{APP_1_FRAMEWORK}}, port {{APP_1_DEV_PORT}})
- `{{APP_DIR}}/{{APP_NAME_2}}` — {{APP_2_DESCRIPTION}} ({{APP_2_FRAMEWORK}}, port {{APP_2_DEV_PORT}})

## Packages

- `{{PACKAGES_DIR}}/{{PACKAGE_NAME_1}}` — {{PACKAGE_1_DESCRIPTION}}
- `{{PACKAGES_DIR}}/{{PACKAGE_NAME_2}}` — {{PACKAGE_2_DESCRIPTION}}

## Claude Code

- `.claude/rules/` load automatically and point to `.claude/rules-snippets/`; read the snippet before relying on a rule.
- Commands are in `.claude/commands/`. Claude Code does not list `.agents/skills/`: check which skills are installed there and read the installed skill's `.agents/skills/<name>/SKILL.md` when it fits.
- For cross-app changes, always coordinate through subagents (orchestrator-first).
