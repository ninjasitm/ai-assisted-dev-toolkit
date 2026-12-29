# AGENTS.md - {{PROJECT_NAME}} Monorepo

**Type:** Monorepo
**Language:** {{LANGUAGE}}
**Build System:** {{BUILD_SYSTEM}}
**Package Manager:** {{PACKAGE_MANAGER}}

## Overview

{{PROJECT_DESCRIPTION}}

## Orientation to recent work

Before any non-trivial task, load the `orient-to-recent-work` skill. Skip it for typos, version bumps, isolated docs edits and mechanical refactors with a known target.

`nitm` below means the absolute path printed by the verified toolkit installer (or a separately verified manual install). Match its SHA-256 to that trusted report before use; never pick a binary by searching the project or `PATH`.

At session start or resume, if root `docs/roadmap.json` exists, run `nitm roadmap sync --root . --write` automatically in writable sessions without another prompt. For read-only or artifact-only tasks use `nitm roadmap status --root .` read-only. Preserve and report conflicts; never edit `docs/roadmap.md` by hand. If the engine is unavailable, report the deferred refresh.

## Structure

```
{{PROJECT_STRUCTURE}}
```

## Tech Stack

### Shared

- **Build System:** {{BUILD_SYSTEM}}
- **Package Manager:** {{PACKAGE_MANAGER}}
- **Language:** {{LANGUAGE}}
- **Linting:** {{LINTER}}
- **Testing:** {{TEST_FRAMEWORK}}

### Apps

| App              | Framework           | Purpose               |
| ---------------- | ------------------- | --------------------- |
| `{{APP_NAME_1}}` | {{APP_1_FRAMEWORK}} | {{APP_1_DESCRIPTION}} |
| `{{APP_NAME_2}}` | {{APP_2_FRAMEWORK}} | {{APP_2_DESCRIPTION}} |

### Packages/Libraries

| Package                                | Purpose                   |
| -------------------------------------- | ------------------------- |
| `{{PACKAGE_SCOPE}}/{{PACKAGE_NAME_1}}` | {{PACKAGE_1_DESCRIPTION}} |
| `{{PACKAGE_SCOPE}}/{{PACKAGE_NAME_2}}` | {{PACKAGE_2_DESCRIPTION}} |
| `{{PACKAGE_SCOPE}}/config`             | Shared configuration      |

## Commands

Root commands cover every app and package. Filtered commands run one workspace, where `<workspace>` is its package name. The filter syntax follows `{{PACKAGE_MANAGER}}` (pnpm and turbo `--filter`, npm `-w`, yarn `workspace`). `dev`, `test`, `lint`, and `build` are the workspace's script names. Default dev port for each app: its own `AGENTS.md`.

| Task            | Root                | Filtered (one workspace)                         |
| --------------- | ------------------- | ------------------------------------------------ |
| Setup           | `{{SETUP_COMMAND}}` | n/a, setup runs once at the root                 |
| Dev server      | `{{DEV_COMMAND}}`   | `{{PACKAGE_MANAGER}} --filter <workspace> dev`   |
| Dev server port | `{{DEV_PORT_FLAG}}` | same flag on the filtered dev command            |
| Test            | `{{TEST_COMMAND}}`  | `{{PACKAGE_MANAGER}} --filter <workspace> test`  |
| Lint            | `{{LINT_COMMAND}}`  | `{{PACKAGE_MANAGER}} --filter <workspace> lint`  |
| Build           | `{{BUILD_COMMAND}}` | `{{PACKAGE_MANAGER}} --filter <workspace> build` |

`{{DEV_PORT_FLAG}}` is the flag or env var that sets the port; `<port>` is the port value.

## App-Specific Context

Each app has its own `AGENTS.md`; read the one you are working in:

- `{{APP_DIR}}/{{APP_NAME_1}}/AGENTS.md` - {{APP_1_DESCRIPTION}} patterns
- `{{APP_DIR}}/{{APP_NAME_2}}/AGENTS.md` - {{APP_2_DESCRIPTION}} patterns

## Standards

Before changing code, read the files in [.claude/rules-snippets/](.claude/rules-snippets/) that match the work: always `coding-standards.md` and `testing.md`, plus patterns, logging, deployment, workflows or version-control as relevant. Before feature or fix coding, also read [documentation](.claude/rules-snippets/documentation.md).

## Project Management

**Tracker:** {{ISSUE_TRACKER}}
**URL:** {{PM_URL}}
**Project Key:** {{PROJECT_KEY}}
**Issue Key Format:** `{{PM_ISSUE_KEY}}`

For tracker tools, CLI fallback and epic discovery load the `issue-tracker` skill, plus the matching CLI skill.

## Agent Conduct & Interaction Rules

Before an ambiguous or high-impact decision, read and follow [agent-conduct](.claude/rules-snippets/agent-conduct.md).

### Clarification & Alignment Guidelines

- **Identify Ambiguity**: Ask a targeted question if a task lacks clear acceptance criteria, inputs, or expected outputs. It blocks only that task and its dependents; other clear work continues.
- **Never assume scope**: "add search" could mean basic text, full-text or faceted search. Ask.
- **Surface conflicts and assumptions**: flag instructions that conflict with the code or docs before writing code; state assumptions and have high-impact ones confirmed.
- **Propose better paths**: a simpler or more idiomatic option, and any debt, anti-pattern or architecture break in the request.
- **Ask first** before adding or upgrading dependencies, or changing anything outside the task's scope.
- **Surface edge cases**: failures, null states and security risks, and ask how to handle them. Warn at once if a change breaks backward compatibility or an API.

### How to Ask Questions

Use numbered options with a trade-off each and your recommendation, or a fill-in-the-blank block for missing data (endpoints, variables). Never an open-ended wall of text.

### Guardrails

- **Never silently change** database schemas, API contracts, or auth flows without confirmation
- **Never skip tests** for assumed-correct behavior; confirm expectations first
- **Prefer reversible changes** when acting without full clarity
- **Consent**: Push, PR creation, deployment and tracker writes each require explicit authorization covering that action. Honor existing scoped authorization; acceptance alone is not consent, unless the accepted step or skill names that action. Invoking a command whose stated purpose is that action, such as `/nitm:commit-push`, authorizes that action only. Before any deploy, or a merge that may start one: read and follow [DEPLOY.md](DEPLOY.md). If it's missing or incomplete, offer to set it up or deploy without it.
- **Never modify shared packages** without considering downstream consumers
- **Clean up temporary artifacts you create** (test folders, builds, copies, screenshots, processes, containers) as soon as they're no longer needed, and at the latest before reporting done. Scripts and tests clean up after themselves, even on failure. Delete only what you created, by exact path. Keep deliverables and any evidence you cite; if something must stay, say where and why

## ⚠️ CRITICAL: Orchestration Checkpoint (READ FIRST)

If the work combines two or more of research, planning, implementation, testing and review, coordinate it through subagents (use Feature Builder or TDD if your tool has one). A single-file edit or a read-only question stays direct. **Before dispatching anything, read and follow [subagent-workflow](.claude/rules-snippets/subagent-workflow.md)**: routing, dependency batches, waiting, blockers, plan changes and model fallback. During a Factory job, Factory's own briefs replace it. `/nitm:plan` reads only the parts its prompt names.

- **Delegate by default** substantial, separable work. The coordinator owns the outcome and verifies every result; give each subagent a narrow scope and the task text itself.
- **Batch by dependency**: at each phase and after each batch, dispatch all ready independent work together with exclusive writable scopes; shared-write or dependent tasks run one at a time. Reconcile each result before dispatching dependents. See [Split Before Dispatch](.claude/rules-snippets/subagent-workflow.md#split-before-dispatch).
- **Cross-app work**: research the boundaries first, change shared packages before the apps that use them, and review downstream impact.
- **Ad-hoc code changes**: before a nontrivial one, follow the delivery loop in [implement](.claude/prompt-snippets/implement.md). A Factory job keeps its own route.
- **Review before done**: before claiming done use `verification-before-completion`; obtain independent review and re-review repairs.
- **Never end silently**: During active multi-step execution, end each turn as DONE, WAITING (pending task handle and resume trigger), or BLOCKED / NEEDS-DECISION (what completed, what remains, exact next user action). Dispatch or partial progress is not completion.
- **Autonomy with blockers**: work autonomously within the approved goal, scope, and permissions. A blocker pauses only its task and dependents: record it and continue independent authorized work. Stop for the user only when no authorized work remains or a mandatory gate applies, and ask through the harness's native question tool when one exists.
- **Approvals**: Spec and plan confirmations remain mandatory human steps; final approval, escalation, and merge behavior follow the job's `APPROVAL_MODE` and `MERGE_MODE`. Delegation or autonomy alone never satisfies a gate. Only a run the user started with `/nitm:autonomously` differs: see `autonomous-mode/run.md`.
- **Plan and spec changes**: ordinary repairs stay in the loop. Otherwise route through the planner and the matching goal-fit check (A for a spec, B for a plan), then any applicable confirmation, then resume (see subagent-workflow Plan and Spec Changes).

## Planning and Factory

Before planning, specifying or taking in a feature request, read [outcome planning](.claude/rules-snippets/outcome-planning.md): intake, routes, PRDs, roadmap and traceability.

**Factory** is the opt-in pipeline for feature-sized work: `/nitm:factory <request>` (Codex: `$nitm-factory`). Load the `factory` skill; setup is in `factory/README.md`. Spec and plan goal-fit checks (A and B) are run by an independent Oracle or read-only reviewer, not the author. Single-session role switching, even as the Codex fallback, does not satisfy that and blocks these gates. Spec and plan confirmations stay mandatory human steps in every approval mode. Jobs name the affected apps and packages in their spec, and checks run for those with the filtered commands in [Commands](#commands).

## Documentation Requirements

Documentation is **mandatory before committing** any feature or fix, in the same commit or PR. **Read and follow [documentation](.claude/rules-snippets/documentation.md)** before feature or fix coding, writing docs or committing, and before creating or demanding a `spec.md` or `plan.md`.

- Features: `apps/{{APP_NAME}}/docs/features/<feature>/` (`<KEY>-<slug>` or `<slug>`); Factory features live in root `docs/features/<feature>/`. Log every fix in `apps/{{APP_NAME}}/docs/fixes/{{YYYY-MM}}.md`. Packages keep their own docs.
- Root `docs/` is only for monorepo-wide concerns (`architecture/`, `integration/`, `guides/`, `constitution.md`). Update `docs/api/`, `README.md` and `CHANGELOG.md` where they apply.
- Exceptions to spec/plan, defined there: the supplied-task exception (`implement`, `implement-feature`, `implement-fixes`), requirement-only `/nitm:plan`, and Factory plan-only jobs.

**Process:** feature branch → spec/plan docs (subject to the requirement-only planning and supplied-task exceptions above) → tests → implementation → docs → lint → build → PR, following {{FRAMEWORK}} and {{LANGUAGE}} best practices.

## Toolkit v7 Engine

- Under `push-mr` you push, open and merge a Factory job only through `nitm factory publish` and `nitm factory merge`. Each needs the job's approval and the user's separate consent. Neither authorizes a deployment or tracker write.
- The standalone `nitm` binary is untrusted and has no grants. Never work around that for CI publication or tracker writes, and never infer approval or publication authority from its output. Before CI or engine work, read `docs/guides/ci-continuation.md`.

## Harness Notes

- **OpenCode** must be V2. Before changing its config, agents or plugins, read and follow [OpenCode bootstrap notes](.claude/prompt-snippets/bootstrap-opencode.md). Keep the user's models, providers and plugins. Do not register or recommend Dynamic Context Pruning (DCP); report an inherited registration and leave it unchanged.
- **Codex** reads `AGENTS.md` (including nested ones) and `.agents/skills/` natively. Linked standards are references to read when relevant, not loaded rules. `.codex/config.toml` stays comment-only and loads only after explicit user trust: never grant self-trust, change security, model or feature defaults, activate MCP servers (native `[mcp_servers.name]` TOML, not `.mcp.json`), or turn Claude frontmatter into Codex agents.
- **Codex setup:** read and follow `.nitm/BOOTSTRAP.md`, or `.claude/prompt-snippets/bootstrap.md` if `.nitm/` is absent; Codex types `$nitm-bootstrap`, not `/nitm:bootstrap`. Identify the harness from runtime evidence or ask; scaffold directories prove nothing.

## Related Documentation

- [README.md](README.md) and [docs/](docs/) - project overview and detail
- [{{APP_DIR}}/{{APP_NAME_1}}/AGENTS.md]({{APP_DIR}}/{{APP_NAME_1}}/AGENTS.md) - App context
- [{{PACKAGES_DIR}}/{{PACKAGE_NAME_1}}/README.md]({{PACKAGES_DIR}}/{{PACKAGE_NAME_1}}/README.md) - Package docs
- [.claude/prompt-snippets/](.claude/prompt-snippets/) and [.claude/agents-snippets/](.claude/agents-snippets/) - sources for every tool's commands and agents. Typed names: `/nitm:<name>` (Claude Code, OpenCode, Copilot), `/nitm-<name>` (Cursor), `$nitm-<name>` (Codex)
