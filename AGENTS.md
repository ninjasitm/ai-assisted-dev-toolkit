# AGENTS.md - AI-Assisted Development Toolkit

**Type:** Template Repository
**Purpose:** Provide AI instruction templates for single repos and monorepos
**Audience:** Developers setting up AI-assisted development workflows

## Small-fix rule (read first)

**Small-fix rule** (any behaviour change, even one line; not comments, docs, typos or version bumps): check who calls or depends on the changed code first. Write a test that fails first (for a bug, one reproducing it), change the code, then get an independent review before calling it done. Nothing else affected: test and review just this change, one reviewer, no plan, spec or routine questions. Affected code elsewhere: test and review it too. The writer may build directly; only the review must be independent; without a reviewer it is BLOCKED. Tell the reviewer to start with `VERDICT: PASS` or `VERDICT: CHANGES`; re-review code changed afterwards. Stricter project rules win. Anything larger: [implement](src/repo/.claude/prompt-snippets/implement.md). A Factory job keeps its own route.

## Overview

This is a **meta-repository** containing templates for AI development instructions. The templates in `src/` are meant to be copied to target projects and customized.

## Orientation to recent work

The [orient-to-recent-work](.agents/skills/orient-to-recent-work/SKILL.md) skill (auto-loaded) orients you to recent project activity before any non-trivial task: CHANGELOG Unreleased, recent commits, recent decisions. Skip for trivial fixes: typos, version bumps, isolated docs updates, mechanical refactors with a known target.

## Structure

```
/
├── src/
│   ├── repo/           # Single repository templates
│   │   ├── .codex/     # Optional native Codex config (comment-only)
│   │   ├── .cursor/    # Cursor IDE config templates
│   │   │   ├── agents/ # Custom agent templates (subagents)
│   │   │   ├── rules/  # IDE behavior rules
│   │   │   └── commands/ # Custom commands
│   │   ├── .github/    # GitHub Copilot templates
│   │   │   ├── agents/ # Custom agent templates (subagents)
│   │   │   ├── instructions/ # Context instructions (source of truth)
│   │   │   └── prompts/ # Reusable prompts
│   │   ├── .claude/    # Claude Code config templates
│   │   │   ├── agents/ # Agent definitions (thin wrappers)
│   │   │   ├── agents-snippets/ # Agent definitions (source of truth)
│   │   │   ├── rules/  # Rules (thin wrappers)
│   │   │   ├── rules-snippets/ # Rules content (source of truth)
│   │   │   ├── prompt-snippets/ # Prompt content (source of truth)
│   │   │   ├── commands/nitm/ # Claude Code commands (thin wrappers)
│   │   │   └── skills/ # Skill definitions
│   │   ├── .agents/    # Pre-installed universal skills
│   │   │   └── skills/ # Bundled skills (TDD, debugging, etc.)
│   │   ├── docs/       # Documentation structure templates
│   │   ├── templates/  # Document templates
│   │   ├── CLAUDE.md   # Redirect → AGENTS.md
│   │   └── AGENTS.md   # Agent context (source of truth)
│   │
│   └── monorepo/       # Monorepo templates
│       ├── .codex/     # Optional native Codex config (comment-only)
│       ├── .cursor/    # Root Cursor config
│       ├── .github/    # Root GitHub config
│       ├── .claude/    # Root Claude Code config
│       ├── .agents/    # Pre-installed universal skills
│       ├── apps/       # App-specific templates
│       └── packages/   # Package templates
│
├── .cursor/            # This repo's Cursor config
├── .github/            # This repo's GitHub config
├── .claude/            # This repo's Claude Code config
│   ├── commands/       # Thin wrappers → prompt-snippets (nitm/: this repo's nitm commands; ponytail-* here)
│   ├── rules/          # Thin wrappers → rules-snippets
│   ├── rules-snippets/ # Rules-specific content fragments
│   └── prompt-snippets/ # Shared content fragments (source of truth)
├── .opencode/          # This repo's OpenCode config
│   ├── commands/       # Custom commands
│   ├── plugins/        # Plugins
│   ├── rules/          # Rules
│   └── opencode.jsonc   # OpenCode configuration
├── .vscode/            # VS Code / GitHub Copilot config
│   └── mcp.json        # Copilot MCP config
├── CLAUDE.md           # Redirect → AGENTS.md
└── AGENTS.md           # This file (source of truth)
```

## Cross-Compatible Architecture

This toolkit uses a layered architecture for cross-tool compatibility (Claude Code + GitHub Copilot + Cursor):

### Shared layer (both Claude Code and Copilot read)

- **`AGENTS.md`** — Single main agent context file (industry standard)
- **`CLAUDE.md`** — Thin redirect to AGENTS.md with @import syntax for prompt snippets
- **`.claude/prompt-snippets/`** — Shared content fragments referenced by both tools

### Copilot source of truth

- **`.github/instructions/`** — Full detailed rules (also powers VS Code non-agent features)
- **`.github/prompts/`** — Reusable prompts

### Claude thin wrappers

- **`.claude/rules/`** — Thin wrappers pointing to `.claude/rules-snippets/`

### Tool-specific

- **Codex** — Native `AGENTS.md` and `.agents/skills/`; shipped templates give the 20 `nitm` commands as `$nitm-<name>` command-skills in `.codex/skills/nitm-<name>/`. No `.rules` file ships: Codex's `.rules` only decide which terminal commands may run outside the sandbox, so rules reach Codex through `AGENTS.md`. Optional comment-only `.codex/config.toml`, loaded only after explicit user trust. Preserve inherited defaults; do not set model/provider, approval, sandbox, security, feature, self-trust, or active MCP settings in the template. Native MCP uses `[mcp_servers.name]` TOML, not `.mcp.json`.
- **Codex bootstrap** — For npm installs, ask Codex to read and follow `.nitm/BOOTSTRAP.md`; manual copies without `.nitm/` use `.claude/prompt-snippets/bootstrap.md` as a task document. Codex types `$nitm-bootstrap`, not `/nitm:bootstrap`. Do not invent Codex custom-agent formats or assume Claude frontmatter compatibility.
- **Harness detection** — Use actual session/runtime evidence or ask the user; default scaffolding includes all harness directories and does not prove installation or use.
- **`.cursor/`** — Cursor IDE (independent, .mdc format)
- **`.opencode/`** — OpenCode use requires V2 for toolkit 4.0.0 and later; Slim >=3.0.0 requires OpenCode >=2.0.7. Bootstrap runs `opencode --version` before changes; V1 must upgrade OpenCode or remain on toolkit 3.x, and missing/unparseable versions block OpenCode steps and marking the installed toolkit version (4.0.0 or later). Use plural `agents`, `commands`, `plugins`, ordered `permissions` (`action`/`resource`/`effect`, actions `shell`/`subagent`), skill-directory arrays, and `mcp.servers`. See [native V2 setup](README.md#native-opencode-v2); the published schema may describe V1 and is not V2 validation authority. Preserve models/providers/user plugins. Slim's separate `prompt`/`permission`/`variant` fields are not host config.
- **`.vscode/mcp.json`** — GitHub Copilot MCP config (`"servers"` key)

### Reference patterns

- **CLAUDE.md** uses `@AGENTS.md` import (for Claude Code) and markdown links in "Related Documentation" (for human readers)
- **`.github/copilot-instructions.md`** is the Copilot equivalent of CLAUDE.md
- **Thin wrappers** in `.claude/`, `.cursor/`, `.github/`, `.opencode/` use markdown links to reference snippet files

Ambient `AGENTS.md` works in OpenCode V2. Config `instructions` entries load only when the runtime injects them (OpenChamber does; other hosts may not), so do not rely on them: write explicit "Read and follow" wrappers regardless. `@refs` are ordinary text: explicitly read referenced snippets. Do not set a temperature; the current runner does not send one. Preserve `lsp: true`; use project lint/typecheck/compiler commands (no V2 LSP tools/diagnostics currently). Back up V1 before native conversion; converted files are incompatible with V1. Activate on the next run/restart.

The local `ponytail.mjs` files are removed from the root and both templates. The OpenCode Ponytail plugin (`@dietrichgebert/ponytail`) is installed globally by the operator; the toolkit does not register it. Bootstrap may check for it and tell the operator to install it globally, but must never add it to project config. `opentmux` stays commented as V1-only. The toolkit root alone intentionally omits `plugins` to inherit existing user/global registrations. Do not edit global config, port local APIs, or introduce bridges. Existing targets may remove only known obsolete toolkit Ponytail `.js`/`.mjs`/`.ts` copies after backup and approval; preserve unrelated local plugins. Plugin/runtime integration has not been tested. The Claude Code hooks in `hooks/*.json` use `${CLAUDE_PLUGIN_ROOT}` and are plugin-only: they fire only when installed through the Ponytail plugin, not from project settings.

## Sub-Agent Patterns

Use the appropriate sub-agents when the task benefits from specialized expertise or parallel execution.

### When to use sub-agents

| Context                                  | Recommended Agent                                            | Why                                   |
| ---------------------------------------- | ------------------------------------------------------------ | ------------------------------------- |
| Orchestration and coordination           | `orchestrator` or `coordinator` or `delegator` or equivalent | Strategic planning and task breakdown |
| Code base exploration and analysis       | `explorer` or equivalent                                     | Focused on understanding codebases    |
| Codebase understanding and documentation | `documenter` or equivalent                                   | Focused on generating documentation   |
| Reviewing templates for quality          | `reviewer` or equivalent                                     | Read-only, focused on standards       |
| Implementing template changes            | `developer` or `fixer` or equivalent                         | Needs write access, follows workflows |
| Planning architecture decisions          | `planner` or `consul` or equivalent                          | Read-only, strategic thinking         |
| PR code review                           | `reviewer` or equivalent                                     | Structured review process             |
| Commit and push                          | `build` or `deployer` or equivalent                          | Execution-focused                     |
| UI design and prototyping                | `designer` or equivalent                                     | Visual and UX expertise               |

### Sub-agent invocation patterns

**Claude Code** (via `.claude/agents/` or plugins in target projects):

```
@reviewer Review the coding standards template
@developer Implement the new placeholder syntax
@planner Design the monorepo structure
```

**GitHub Copilot** (via `.github/agents/` or plugins in target projects):

```
@reviewer Review the coding standards template
@developer Implement the new placeholder syntax
```

**OpenCode** (via `.opencode/agents/` or plugins in target projects):

```
@reviewer Review the coding standards template
@developer Implement the new placeholder syntax
@planner Design the monorepo structure
```

### Sub-agent guidelines

1. **Choose the right agent** — Match the agent's role to the task
2. **Provide context** — Reference the relevant rules-snippets or prompt-snippets
3. **Set constraints** — Use tool restrictions for read-only agents (researcher, reviewer)
4. **Chain when needed** — Planner → Developer → Reviewer for complex changes
5. **Delegate by default** — Delegate substantial, safely separable discovery, implementation, test, and review work. The coordinator keeps outcome responsibility; trivial or context-heavy work stays direct.
6. **Batch by dependency** — At the start of each phase and after reconciling each batch, find all substantial ready independent work and dispatch it together where scopes are disjoint and inputs settled. Split broad implementation before dispatch into focused owners. Dependent or shared-write tasks run sequentially. Reconcile each result before dispatching dependents; never bypass approval or review gates. See [Split Before Dispatch](src/repo/.claude/rules-snippets/subagent-workflow.md#split-before-dispatch) and the [monorepo workflow](src/monorepo/.claude/rules-snippets/subagent-workflow.md#split-before-dispatch).
7. **Never end silently** — During active multi-step execution, end each turn as DONE, WAITING (pending task handle and resume trigger), or BLOCKED / NEEDS-DECISION (what completed, what remains, exact next user action). Dispatch or partial progress is not completion. Spec and plan confirmations remain mandatory human steps; final approval, escalation, and merge behavior follow the job's `APPROVAL_MODE` and `MERGE_MODE`. Delegation or autonomy alone never satisfies a gate.
8. **Autonomy with blockers** — Work autonomously within the approved goal, scope, and permissions. A blocker pauses only its task and dependents: record it, defer non-global questions, and continue independent authorized work. Stop for the user only when no authorized work remains or a mandatory gate applies, and ask through the harness's native question tool when one exists.

Full workflow, including resume and checkpoint rules: `src/repo/.claude/rules-snippets/subagent-workflow.md`.

## Clarification & Alignment Guidelines

### 1. Proactive Clarification

- **Identify Ambiguity**: Ask a targeted question if a task lacks clear acceptance criteria, inputs, or expected outputs. It blocks only that task and its dependents; independent work with clear requirements continues (see Autonomy with blockers, item 8).
- **Resolve Conflicts**: Flag conflicting instructions between the user prompt, existing code, and documentation before writing code.
- **Expose Assumptions**: State your assumptions clearly and ask for validation before proceeding with high-impact changes.

### 2. Technical Validation & Alternatives

- **Propose Better Paths**: Suggest a simpler, more performant, or more idiomatic alternative if you see a better way to solve the problem.
- **Flag Code Smells**: Alert the team if the requested changes introduce technical debt, anti-patterns, or break existing architectural rules.
- **Check Dependencies**: Ask for verification if a task requires adding new third-party libraries or upgrading existing versions.

### 3. Scope & Edge Case Management

- **Surface Edge Cases**: List potential failures, null states, or security risks you discover, and ask how to handle them.
- **Prevent Scope Creep**: Ask for permission before modifying files or logic outside the explicit scope of the assigned task.
- **Clarify Breakages**: Warn the user immediately if a requested change will intentionally break backward compatibility or existing APIs.
- **Clean Up Temporary Artifacts**: Remove what you create (test folders, builds, copies, screenshots, processes, containers) as soon as they're no longer needed, and at the latest before reporting done. Have scripts and tests clean up after themselves, including on failure. Delete only what you created, by exact path. Keep deliverables and any evidence you cite; if something must stay, say where and why. `npm test` removes its own temp folders (`test/helpers/tmp-clean.js`).

### 4. How to Ask Questions (Response Formatting)

When stopping to ask a question, do not just post an open-ended block of text. Format your query using one of these two structures:

- **Structured Multiple-Choice**: For architectural, design, or logic choices, provide a numbered list of distinct options. Include a brief pro/con or trade-off for each path so the user can quickly respond with just a number (e.g., "Go with Option 2").
- **Targeted Text Input**: For missing data, API endpoints, or environment variables, provide a clear, pre-formatted Markdown template or fill-in-the-blank block. The user should be able to copy, fill out, and return it with minimal friction.

## Template Conventions

### Placeholder Syntax

All templates use `{{PLACEHOLDER}}` syntax for customizable values:

- `{{PROJECT_NAME}}` - Project name
- `{{FRAMEWORK}}` - Primary framework (Next.js, Nuxt, Laravel, Django, etc.)
- `{{LANGUAGE}}` - Programming language (TypeScript, PHP, Python, C#, etc.)
- `{{PACKAGE_MANAGER}}` - Package manager (npm, pnpm, composer, pip, etc.)
- `{{DEV_PORT}}` - Development server port
- `{{DEPLOY_PLATFORM}}` - Deployment target

### File Types

| Extension          | Purpose              | Used By        |
| ------------------ | -------------------- | -------------- |
| `.mdc`             | Cursor rules         | Cursor IDE     |
| `.md`              | Commands/prompts     | Cursor/Copilot |
| `.prompt.md`       | Reusable prompts     | GitHub Copilot |
| `.instructions.md` | Context instructions | GitHub Copilot |

## Bundled Skills

The toolkit includes 36 pre-installed universal skills in `src/repo/.agents/skills/` and `src/monorepo/.agents/skills/`:

| Skill                            | Purpose                                  |
| -------------------------------- | ---------------------------------------- |
| `acli`                           | Atlassian CLI (ACLI) command reference   |
| `autonomous-mode`                | After an approved plan, progress unblocked work and reserve human-only items for the developer |
| `bkt-cli`                        | Bitbucket CLI (bkt) command reference    |
| `brainstorming`                  | Structured ideation sessions             |
| `code-simplifier`                | Simplify and clean up code               |
| `code-review`                    | Request and do reviews against requirements and project standards |
| `design-system`                  | UI-only guidance to find and follow authoritative project/app UI patterns |
| `dispatching-parallel-agents`    | Coordinating multiple AI agents          |
| `executing-plans`                | Following through on plans               |
| `factory`                        | Opt-in spec-to-merge feature pipeline    |
| `finishing-a-development-branch` | Completing and merging branches          |
| `gh-cli`                         | GitHub CLI helpers                       |
| `glab-cli`                       | GitLab CLI helpers                       |
| `grill-me`                       | Clarify blocking uncertainty before approval |
| `issue-tracker`                  | Issue tracking workflows                 |
| `improve-codebase-architecture`  | Opt-in architecture scan with report in chat only |
| `learn`                           | Propose approved project-memory or narrow docs/skills improvements after verified merge |
| `linear-cli`                     | Linear CLI helpers                       |
| `logging`                        | Structured logging standards             |
| `orient-to-recent-work`          | Orient to recent project activity        |
| `ponytail`                       | Lazy senior dev mode                     |
| `ponytail-audit`                 | Audit code for ponytail compliance       |
| `ponytail-debt`                  | Track ponytail debt items                |
| `ponytail-review`                | Review code with ponytail standards      |
| `project-documentation`          | README, comments, ADRs, changelogs       |
| `receiving-code-review`          | Responding to review feedback            |
| `retro`                           | Advisory retrospective for accepted Factory decisions |
| `security-reviewer`              | Security-focused code review             |
| `subagent-driven-development`    | Breaking tasks into subagent chunks      |
| `systematic-debugging`           | Structured debugging methodology and debug dispatch         |
| `test-driven-development`        | TDD with red-green-refactor workflow     |
| `using-git-worktrees`            | Git worktree workflows                   |
| `using-superpowers`              | Leveraging the full skill system         |
| `verification-before-completion` | Quality checks before claiming work done |
| `writing-plans`                  | Creating implementation plans            |
| `writing-skills`                 | Creating effective SKILL.md files        |

## Commands

Run from the repository root. This repo has no app, so there is no dev server, dev port, lint, or build step.

| Task                 | Command                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------- |
| Setup (for `npm test`) | `npm install --no-save --no-package-lock --no-audit --no-fund`. Node >=18. No lockfile is committed: do not use `npm ci` |
| Dev server / port    | Not applicable                                                                                                |
| Test                 | `npm test` (`node --test`; needs the setup step, since `test/skill-yaml.test.js` requires `yaml`)             |
| Parity               | `bash scripts/check-parity.sh`                                                                                |
| Skill integrity      | `npm run skills:check` (when shipped skill files change)                                                      |
| Lint / Build         | Not applicable: no `lint` or `build` script in `package.json`                                                 |

Factory panel: to update the OpenChamber SDK (or its Bun), change `PINS` in `scripts/build-factory-panel.js`, run `npm install --prefix <tools dir> --ignore-scripts --save-exact` with those pins, then `node scripts/build-factory-panel.js --tools <tools dir>`.

## Factory (maintainer)

Opt-in, and maintainer-only: `factory/` and `.agents/skills/factory/` are not published. Read [.agents/skills/factory/SKILL.md](.agents/skills/factory/SKILL.md) for the overrides and [factory/README.md](factory/README.md) for setup and open items. Settings: base `dev` (not `main`), human approval, review lenses `code`, `security`, and `ux` (instruction clarity), spec and plan gates mandatory, merge `local` and never pushed, no preview deployment. Commit, push, PR, merge, release, and deploy each need explicit approval from the user, and approval for one does not cover another.

Commit, push, PR, merge, release, deploy, and each GitHub reply or resolution need the user's explicit approval here; this overrides all skill and command text, including `gh-cli`'s "accepted step".

## Maintainer Branch and Deployment Policy

Global install mode uses only `~/.config/opencode`; test it with an isolated temporary home, never the maintainer's real global configuration. The engine keeps consent in the account's real home whatever `HOME` says: run a built `nitm` binary by hand only in a sandbox with `/home` and `/etc/passwd` replaced (Go tests replace it themselves). The optional runtime smoke check is `NITM_RUNTIME_SMOKE=1 node --test test/runtime-smoke.test.js`.

For toolkit-maintainer work, branch from the current `dev` branch, including release preparation; `main` is the production branch and is a work base only when the user explicitly asks to patch a production issue. Keep `dev` synchronized with `main`: promptly backport or otherwise safely sync every change made on `main`—including production patches and release bookkeeping—back to `dev` after deployment. Preserve the repository’s normal review/approval gates and use a non-destructive sync; do not overwrite divergent work. If synchronization cannot be completed safely, stop and report the divergence for resolution.

### Maintainer change loop

Every toolkit-maintainer change that is neither a small fix (small-fix rule above) nor one with no behaviour (typo, version bump, isolated doc line) runs a Factory-style loop before it is committed for a PR, merged or released:

1. **Requirements** — Save the user's request(s) verbatim, plus later decisions, in a scratchpad requirements file. That file is the review baseline.
2. **Build** — Builders own disjoint paths. For shipped template changes, update both `src/repo` and `src/monorepo`; for maintainer-only changes, leave the templates untouched. Update the CHANGELOG, `package.json` version and `bin/skill-integrity.manifest.json` when affected.
3. **Verify** — `npm test` and `scripts/check-parity.sh` exit 0 on the settled tree. Record the exact commands and exit codes.
4. **Review** — Fresh, independent, read-only reviewers run in parallel, one per applicable lens: code, security, and ux (instruction clarity for operators and agents). A further reviewer checks the change against the requirements file. Each reply starts with `VERDICT:`. A builder never reviews its own work, and switching roles inside one session does not count as fresh context.
5. **Repair** — Send `CHANGES` findings back to the builder session that owns them. Then rerun verification and re-review the affected lenses, and repeat until every lens returns PASS. After three review rounds, only blocker findings, or findings that touch something the user asked for, reopen a lens. Record other majors as follow-up issues and list them at Accept. If the same area keeps drawing new findings, simplify it rather than adding more procedure.
6. **Approve** — A fresh approver checks the final diff, the evidence and every lens verdict, then returns APPROVE or CHANGES. On `CHANGES`, return to Repair, verify the settled tree, repeat the affected reviews, and get a fresh approval before Accept.
7. **Accept** — Report to the user with the evidence and wait. Commit, push, PR, merge, release and deploy each need the user's explicit go-ahead, and the branch and sync rules above still apply.

## Working on This Repository

When modifying templates:

1. **Preserve placeholders** - Keep `{{VAR}}` syntax intact
2. **Stay generic** - Avoid project-specific references
3. **Document placeholders** - List required variables in README
4. **Test templates** - Verify syntax is valid after placeholder replacement

## Template Categories

### Single Repo (`src/repo/`)

For standard repositories with a single project:

- Web applications
- API servers
- CLI tools
- Libraries

### Monorepo (`src/monorepo/`)

For monorepos with:

- Multiple apps (`apps/`)
- Shared packages (`packages/`)
- Workspace-level configuration

## Contributing

When modifying templates:

1. **Preserve placeholders** - Keep `{{VAR}}` syntax intact
2. **Stay generic** - Avoid project-specific references
3. **Test changes** - Verify templates work after placeholder replacement
4. **Update documentation** - Keep README.md in sync with changes

## Related Documentation

- [README.md](README.md) - Usage guide and placeholder reference
- [src/repo/](src/repo/) - Single repository templates
- [src/monorepo/](src/monorepo/) - Monorepo templates
