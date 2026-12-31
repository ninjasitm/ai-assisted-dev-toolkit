# {{PROJECT_NAME}}

{{PROJECT_DESCRIPTION}}

## Common Placeholders

Templates use `{{PLACEHOLDER}}` syntax (SCREAMING_SNAKE_CASE). The most common placeholders:

| Placeholder | Description |
| --- | --- |
| `{{PROJECT_NAME}}` | Project name |
| `{{FRAMEWORK}}` | Primary framework (Next.js, Nuxt, Laravel, Django, etc.) |
| `{{LANGUAGE}}` | Programming language (TypeScript, PHP, Python, C#, etc.) |
| `{{PACKAGE_MANAGER}}` | Package manager (npm, pnpm, composer, pip, etc.) |
| `{{DEV_PORT}}` | Development server port |
| `{{DEV_PORT_FLAG}}` | Flag or env var that sets the dev port |
| `{{SETUP_COMMAND}}` | Install command |
| `{{DEV_COMMAND}}` | Dev server command |
| `{{TEST_COMMAND}}` | Test command |
| `{{LINT_COMMAND}}` | Lint command |
| `{{BUILD_COMMAND}}` | Build command |
| `{{CHECK_TYPES_COMMAND}}` | Type check command |
| `{{FORMAT_COMMAND}}` | Format command |
| `{{TEST_COVERAGE_COMMAND}}` | Test coverage command |
| `{{E2E_COMMAND}}` | End-to-end test command |
| `{{DEPLOY_PLATFORM}}` | Deployment target |
| `{{ISSUE_TRACKER}}` | Issue tracker (Jira, Linear, GitHub Issues) |
| `{{ISSUE_ID}}` | Issue or ticket identifier |
| `{{FEATURE_NAME}}` | Feature name |
| `{{PROJECT_DESCRIPTION}}` | Short project description |
| `{{DEFAULT_BRANCH}}` | Default git branch (e.g., main) |
| `{{REPO_URL}}` | Repository URL |
| `{{SRC_DIR}}` | Source directory |
| `{{TEST_DIR}}` | Test directory |
| `{{FILE_EXTENSION}}` | Primary source file extension |

Individual templates and skills may use additional placeholders; those are documented in the template's own header or README.

## Tech Stack

- **Framework:** {{FRAMEWORK}}
- **Language:** {{LANGUAGE}}
- **Styling:** {{STYLING}}
- **Package Manager:** {{PACKAGE_MANAGER}}

## Template Placeholders

The following placeholders must be replaced when customizing this template:

| Placeholder             | Description                                                |
| ----------------------- | ---------------------------------------------------------- |
| {{PROJECT_NAME}}        | Project name (kebab-case).                                 |
| {{PROJECT_DESCRIPTION}} | Short description of the project.                          |
| {{FRAMEWORK}}           | Primary framework (with version if applicable).            |
| {{LANGUAGE}}            | Primary programming language (with version if applicable). |
| {{STYLING}}             | Styling solution (e.g., Tailwind, CSS Modules).            |
| {{PACKAGE_MANAGER}}     | Package manager (npm, pnpm, yarn, bun).                    |
| {{NODE_VERSION}}        | Required Node.js version.                                  |
| {{REPO_URL}}            | Repository URL.                                            |
| {{DEV_PORT}}            | Development server port.                                   |
| {{SRC_STRUCTURE}}       | High-level source folder structure.                        |
| {{LICENSE_TYPE}}        | License identifier (e.g., MIT, Apache-2.0).                |
| {{SRC_DIR}}             | Source directory (e.g., src, app, lib).                    |
| {{TEST_DIR}}            | Test directory (e.g., tests, test, spec).                  |
| {{FILE_EXTENSION}}      | Primary file extension (e.g., ts, js, tsx).                |
| {{DEFAULT_BRANCH}}      | Default git branch (e.g., main, master).                   |

## Getting Started

### Prerequisites

- Node.js {{NODE_VERSION}}
- {{PACKAGE_MANAGER}}

### Installation

```bash
# Clone the repository
git clone {{REPO_URL}}
cd {{PROJECT_NAME}}

# Install dependencies
{{SETUP_COMMAND}}

# Start development server
{{DEV_COMMAND}}
```

The development server will start at `http://localhost:{{DEV_PORT}}`.

## Project Structure

```
{{PROJECT_NAME}}/
├── src/
│   ├── {{SRC_STRUCTURE}}
├── tests/
├── docs/
├── .cursor/           # Cursor IDE configuration
├── .github/           # GitHub configuration
└── package.json
```

## Scripts

| Command                         | Description              |
| ------------------------------- | ------------------------ |
| `{{DEV_COMMAND}}`   | Start development server |
| `{{BUILD_COMMAND}}` | Build for production     |
| `{{TEST_COMMAND}}`  | Run tests                |
| `{{LINT_COMMAND}}`  | Run linter               |

## Development

See the following files for AI-assisted development:

- [AGENTS.md](AGENTS.md) - AI agent context
- `.cursor/rules/` - Cursor IDE rules
- `.github/copilot-instructions.md` - GitHub Copilot instructions

## Toolkit v7: Outcome-Driven Development

Toolkit v7 plans from the intended outcome. Factory and `/nitm:plan` route each request, keep a product artifact trail and use a standalone `nitm` engine for deterministic decisions. Agents keep interpretation and review. The Factory pipeline is described in `factory/README.md` when Factory is installed.

### Outcome planning

- Full features: PRD → Spec → Plan. Small eligible new features: a confirmed plan-only route. Fixes and maintenance: their existing workflows.
- A PRD holds outcomes, supporting goals, stable `### US-<n>` stories, exclusions and decisions. An approved PRD is reused. A PRD never carries roadmap delivery status; that lives in `docs/roadmap.json`.
- `/nitm:plan` stops after artifact approval. Nothing executes from `/nitm:plan`.
- Spec and Plan confirmations stay mandatory in every mode.
- Trace outcomes through goals, stories, requirements, acceptance criteria and evidence where applicable.

### Roadmap and features

- Bootstrap creates exactly one `docs/roadmap.json` (authoritative) and one `docs/roadmap.md` (generated by the engine). Never edit the Markdown. An empty roadmap is valid.
- Statuses are `planned`, `active`, `deferred`, `delivered` and `archived`. `delivered` requires completion and verification evidence; closed tickets alone are not enough. Delivery does not imply acceptance.
- Every managed feature has one disposition: an initiative association, or an explicit operational classification for genuinely non-product work. Unresolved features are kept as pending entries, which never block PR creation or authorized deployment. See "Pending feature reconciliation" in `factory/README.md`.
- Check the roadmap read-only with `nitm roadmap validate --root .`. Bootstrap and sync write only with an explicit `--write`, and writing grants no approval or publication authority.
- Tracker discovery is read-only and produces a preview. Tracker changes follow Consent in AGENTS.md; protected-host actions still need grants. Tracker status alone never sets roadmap delivery or acceptance.

### Operator authorization

In interactive Factory `push-mr` mode, a fresh `/nitm:factory approve <id>` after the scope preview can cover one reviewed job-branch push and opening one PR. See `factory/README.md` for the session limits. Automated actions still require protected authority.

Operator policy sets the maximum authority. It lives in protected storage outside the repository. Project settings and workflow records can only narrow it, and they cannot supply grants or credentials. Each grant is bound to one action, repository, revision, destination, environment and expiry, and it is checked again immediately before the effect. Acceptance, publication and deployment are separate decisions. The Operator authorization section of `factory/README.md` has the full model.

### Functional QA

Every acceptance criterion gets every feasible automated check. A process that starts, a page that loads or a passing build is not evidence. A human check needs an explicit `PASS` and `accept` for the tree under review. No answer is never sign-off. The Functional QA section of `factory/README.md` has the full rules.

### Runtime integrations and DCP

`doctor` reports effective status separately from your saved preferences. No platform is qualified yet. The first target is Linux amd64. The proposed isolated profile has its own home directory, so Git settings and provider logins may be unavailable. Only use it with trusted workspaces and reviewed plugins. Leave existing settings intact if setup reports a conflict.

- Runtime hooks (workflow checks, app answers at once, notices, allowlisted shell environment, local skill counts and context advice at 90% or more) act only in a project that has them on. The guided installer turns them on with the setup plugin; `hooks on` and `hooks off` change it (OpenCode and Claude Code). Claude Code has no skill counts, context advice or shell environment.
- The toolkit never forces context compaction; native compaction stays in charge.
- DCP is not registered, recommended or shipped by this template. Remediation only: if your user or global configuration registers it, remove the entry there yourself.

### Disable and rollback

- Installing the v7 package requires a verified `nitm` engine for your platform (Linux, macOS or Windows, on amd64 or arm64). Node is needed only for the npm installer; the engine runs without it.
- Nothing else needs removing to disable the engine. If its bundle is missing or altered, Factory refuses and writes nothing; reinstall the package rather than editing its files.
- To roll back, return the project to a tag or commit taken before the upgrade and reinstall the earlier release. Commit or tag the project before every toolkit upgrade so the rollback is a git operation.

### CI continuation

`docs/guides/ci-continuation.md` documents `nitm ci resume`, the opt-in protected `nitm host` invocation, exit codes 0–4, replay and the protected-host boundary. The toolkit creates no CI workflow. The example in that guide stays inactive until you review and register it.

## AI Instructions and Commands

### Native OpenCode V2

The toolkit requires **OpenCode V2 (major >=2)** for OpenCode use; oh-my-opencode-slim >=3.0.0 requires OpenCode >=2.0.7. Bootstrap, patch, and upgrade run `opencode --version` before changes (optional leading `v` accepted). V1 must stop before OpenCode customization/migration or writing the version marker: upgrade OpenCode to V2. A missing CLI or unparseable version stops OpenCode steps and version marking until confirmed/installed. Confirm harness use from runtime evidence or ask, not scaffold directories; other-harness-only setup is unaffected.

This template does not register or recommend Dynamic Context Pruning (DCP). If your user or global OpenCode configuration registers it, remove that entry there yourself; the toolkit reports inherited registrations and leaves them unchanged. `opentmux` remains commented as V1-only. The OpenCode Ponytail plugin (`@dietrichgebert/ponytail`) is installed globally by the operator and is not registered by the toolkit. Bootstrap may check for it and tell the operator to install it globally, but never adds it to project config. The obsolete local Ponytail plugin is no longer bundled; no local API port or bridge is used. For existing projects, back up and obtain approval before removing only known toolkit `.opencode/plugins/ponytail.js`, `.mjs`, or `.ts` copies; preserve unrelated local plugins and global plugins. Native local plugins are discovered automatically. The Claude Code hooks in `hooks/*.json` use `${CLAUDE_PLUGIN_ROOT}` and are plugin-only: they fire only when installed through the Ponytail plugin, not from project settings.

With approval, merge `"plugins": ["oh-my-opencode-slim@3.0.0"]` locally without replacing other registrations. Slim's separate strict schema retains `prompt`, `permission`, and `variant`; do not host-migrate it. The external starter is a separate package, not automatically upgraded. Plugin/runtime integration has not been tested.

Use native `agents`/`system`, ordered `permissions` (`action`/`resource`/`effect`, `shell`/`subagent`), `commands`/`subagent`, `plugins` with `{ "package": "…", "options": {} }`, skill-directory arrays, and `mcp.servers` with inverse `disabled` and `timeout.catalog`/`timeout.execution`. Follow the [V2 migration guide](https://opencode.ai/v2/docs/migrate-v1) and [plugin guide](https://opencode.ai/v2/docs/build/plugins); the published schema may describe V1 and is not V2 validation authority.

Ambient `AGENTS.md` works. Config `instructions` entries load only when the runtime injects them (OpenChamber does; other hosts may not), so do not rely on them: write explicit "Read and follow" wrappers regardless. `@refs` are ordinary text: read linked snippets explicitly. Do not set a temperature; the current runner does not send one. Preserve `lsp: true`; use project lint/typecheck/compiler commands (no V2 LSP tools/diagnostics currently).

`--env opencode` supplies minimal shared references without activating other harnesses. Back up V1, merge rather than clobber models/providers/plugins, and activate on the next run/restart. Native-converted files are incompatible with V1. Verify with installed V2; `doctor` is not runtime validation.

### Native Codex

`--env codex` includes `.codex/`, `.agents/`, and shared context, plus `.github/instructions/` and `.claude/rules-snippets/` solely to supply AGENTS-linked standards and their wrapper source content. No other harness command, agent, or config directories are installed; these references do not establish Copilot/Claude use or load automatically as Codex rules. Other harness scopes are unchanged.

Codex reads `AGENTS.md` and `.agents/skills/` natively. The optional comment-only `.codex/config.toml` preserves inherited defaults and is loaded only after explicit user trust; it does not grant trust or activate MCP servers. Codex MCP uses native `[mcp_servers.name]` TOML, not `.mcp.json`.

For npm setup, ask Codex to read and follow `.nitm/BOOTSTRAP.md`. For manual copies without `.nitm/`, provide `.claude/prompt-snippets/bootstrap.md` as a task document (copy the shared snippets too). For AI-guided updates, provide `.claude/prompt-snippets/bootstrap-patch.md`. The commands below are typed `/nitm:<name>` in Claude Code, OpenCode and Copilot, `/nitm-<name>` in Cursor and `$nitm-<name>` in Codex; tool-specific custom-agent formats are not native Codex agent definitions. Bootstrap must identify the actual running harness or ask, not infer it from scaffolded directories.

This repository includes AI instruction files to standardize development workflows across tools. The `.cursor/` and `.github/` folders define how AI assistants should analyze, plan, implement, and review changes.

### Planning

- `/nitm:specify` — Create or refine a feature specification.
- `/nitm:plan` — Outcome intake, then approved planning artifacts (PRD, Spec and Plan as the route requires). Stops after approval and never executes.
- `/nitm:tasks` — Break work into actionable tasks.
- `/nitm:assign-tasks` — Convert requirements into tickets in `{{ISSUE_TRACKER}}`.

### Implementing

- `/nitm:implement-feature` — Implement a feature from tasks/specs with validation.
- `/nitm:implement-fixes` — Apply focused bug fixes with testing and PR notes.

### Reviewing

- `/nitm:review` — Run a structured code review checklist for changes.
- `/nitm:review-pr` — Review pull requests with architecture, testing, and security checks.

### Code Management

- `/nitm:commit-push` — Create conventional commits and push safely to a feature branch.

## Contributing

1. Create a feature branch
2. Make your changes
3. Run tests and linting
4. Submit a pull request

## License

{{LICENSE_TYPE}}
