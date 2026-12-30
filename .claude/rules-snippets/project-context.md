# Project context rules

## Toolkit architecture

This is a **template repository** for AI development instructions.

## Purpose

- Provide reusable AI instruction templates for Claude Code, Codex, GitHub Copilot, Cursor, and OpenCode.
- Support both single repositories and monorepos.
- Use placeholder syntax `{{VAR}}` for project-specific customization.
- Review the README placeholder reference before editing templates.

## Structure

- `src/repo/` - Templates for single repository projects.
- `src/monorepo/` - Templates for monorepo projects.
- Root `.cursor/` and `.github/` - This toolkit's own configuration.

## Template types

- **AGENTS.md** - AI agent context files.
- **CLAUDE.md** - Claude Code redirect to AGENTS.md.
- **Cursor rules** - `.mdc` files for IDE behavior.
- **Cursor commands** - `.md` files for custom workflows.
- **GitHub prompts** - `.prompt.md` files for reusable prompts.
- **GitHub instructions** - `.instructions.md` files for context.
- **Claude rules** - Thin wrappers pointing to shared rule snippets.
- **Rule snippets** - Shared content in `.claude/rules-snippets/`.

## Cross-compatible architecture

This toolkit uses a layered architecture for cross-tool compatibility:

1. **Shared layer**:
   - `AGENTS.md` — Main agent context
   - `.agents/skills/` — Shared skill definitions
   - `.claude/prompt-snippets/` — Shared content fragments

2. **Shared sources and Copilot wrappers**:
   - `.claude/rules-snippets/` — Shared rules
   - `.claude/agents-snippets/` — Shared agent definitions
   - `.claude/prompt-snippets/` — Shared command prompts
   - `.github/instructions/`, `.github/agents/`, `.github/prompts/` — Copilot wrappers

3. **Claude thin wrappers**:
   - `.claude/rules/` — Points to `.claude/rules-snippets/`
   - `.claude/agents/` — Points to `.claude/agents-snippets/`
   - `.claude/commands/` — Points to `.claude/prompt-snippets/`

4. **Tool-specific**:
   - `.codex/` — Codex
   - `.cursor/` — Cursor IDE (independent)
   - `.opencode/` — OpenCode
   - `.cursor/mcp.json` — Cursor MCP config
   - `.vscode/mcp.json` — GitHub Copilot MCP config
