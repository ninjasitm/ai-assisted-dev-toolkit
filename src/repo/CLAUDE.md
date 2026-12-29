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
- Package manager: {{PACKAGE_MANAGER}}

## Claude Code

- `.claude/rules/` load automatically and point to `.claude/rules-snippets/`; read the snippet before relying on a rule.
- Commands are in `.claude/commands/`. Claude Code does not list `.agents/skills/`: check which skills are installed there and read the installed skill's `.agents/skills/<name>/SKILL.md` when it fits.
