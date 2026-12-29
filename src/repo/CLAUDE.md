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
- Commands are in `.claude/commands/`. Claude Code does not list `.agents/skills/`: when one of these fits, read `.agents/skills/<name>/SKILL.md`: acli, autonomous-mode, bkt-cli, brainstorming, code-review, code-simplifier, design-system, dispatching-parallel-agents, executing-plans, factory, finishing-a-development-branch, gh-cli, glab-cli, grill-me, improve-codebase-architecture, issue-tracker, learn, linear-cli, logging, orient-to-recent-work, ponytail, ponytail-audit, ponytail-debt, ponytail-review, project-documentation, receiving-code-review, retro, security-reviewer, subagent-driven-development, systematic-debugging, test-driven-development, using-git-worktrees, using-superpowers, verification-before-completion, writing-plans, writing-skills.
