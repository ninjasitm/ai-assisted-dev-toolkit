# Documentation Guidelines

## Where documentation goes

| What | Path |
| --- | --- |
| Feature (spec + plan) | `docs/features/{{ISSUE_ID}}-{{FEATURE_NAME}}/` |
| Fix log | `docs/fixes/{YYYY-MM}.md` |
| Complex fix (spec + plan) | `docs/fixes/{{ISSUE_ID}}-FIX-NAME/` |
| Architecture (ADRs) | `docs/architecture/{{NNNN}}-{{DECISION_TITLE}}.md` |
| API, integration, guides | `docs/api/`, `docs/integration/`, `docs/guides/` |
| Principles | `docs/constitution.md` |
| Changelog | `CHANGELOG.md` |

## Features

Write feature docs for new user-facing features, APIs or major services, reusable modules, significant architectural changes and ticketed work ({{ISSUE_TRACKER}}).

The [requirement-only planning exception](#requirement-only-planning-exception) takes precedence over the spec-first sequence below for `/nitm:plan`, `/nitm:tasks` and `/nitm:assign-tasks` without a specification.

**Required Files** (subject to the [requirement-only planning exception](#requirement-only-planning-exception) and the separate [supplied-task exception](#supplied-task-exception)): `spec.md` and `plan.md` in `docs/features/{{ISSUE_ID}}-{{FEATURE_NAME}}/`. Otherwise create them before implementation (`/nitm:specify`, then `/nitm:plan`; templates `templates/feature-spec.template.md` and `templates/feature-plan.template.md`) and keep them current.

## Fixes

A complex fix (multi-file, several components or features, architectural change, migration or data transformation, or needing detailed root-cause analysis or significant testing) gets a folder with `spec.md` and `plan.md`. Every other fix is a section in the monthly log under `docs/fixes/`; **never** an individual file.

Update `CHANGELOG.md` for releases, breaking changes, new features and critical fixes.

Before adding a fix-log or changelog entry, starting a log, writing an ADR or deprecating something, read [documentation-reference](documentation-reference.md).

## Quality and upkeep

- [ ] Clear, concise Markdown following project conventions, with diagrams where they help
- [ ] Code examples tested and working; links valid
- [ ] Metadata present (dates, status, links)
- [ ] Documentation reviewed by at least one other person
- [ ] Related docs linked (from code comments too), no duplicates, one documentation type per folder
- [ ] Quarterly: audit feature docs for accuracy. Each release: update the changelog and version documentation

## Pre-Commit Documentation Gate

**⚠️ MANDATORY: Documentation MUST be written or updated BEFORE committing code. This is a hard requirement — no commit should land without the corresponding docs entry.**

### Requirement-Only Planning Exception

For `/nitm:plan` without an existing specification, preserve the original supplied requirements and acceptance criteria in `plan.md` under **Requirements Source** and **Acceptance Criteria**; do not require or create `spec.md`. `/nitm:tasks` and `/nitm:assign-tasks` consume that plan source when no specification exists; keep acceptance criteria out of the slim task checklist. This exception overrides the spec prerequisite and mandatory spec-first sequence above and in the documentation checklist only for these planning artifacts. It does not authorize implementation, replace artifact review, waive required human approvals, or change any other documentation duties. The separate implementation-command supplied-task exception remains unchanged.

### Factory Plan-Only Exception

For a Factory job on the plan-only route, when supported by the configured factory skill and selected at Intake, the job's `plan.md` carries the supplied requirements under **Requirements Source** and **Acceptance Criteria**, and no `spec.md` is written. This overrides the spec prerequisite and the spec-first sequence, here and in the checklist, only for that job's feature folder. It changes no other documentation duty, no approval gate, and not the spec route.

### Supplied-Task Exception

For changes made by the `implement`, `implement-feature` and `implement-fixes` commands only, the task supplied to the command replaces the spec and plan prerequisites. Do not create or require `spec.md` or `plan.md` (feature folders or complex fix folders) unless the user asks for them. This exception covers only the spec and plan items below. Every other applicable item still applies.

### Pre-Commit Checklist

Before running `git commit`, verify ALL items that apply to your change:

**All changes:**

- [ ] **Features**: `docs/features/{{ISSUE_ID}}-{{FEATURE_NAME}}/spec.md` exists and reflects the current implementation
- [ ] **Features**: `docs/features/{{ISSUE_ID}}-{{FEATURE_NAME}}/plan.md` is updated if scope changed
- [ ] **Fixes**: Entry added to `docs/fixes/{YYYY-MM}.md` (or complex fix folder created)
- [ ] **Breaking changes**: `CHANGELOG.md` updated
- [ ] **Architectural decisions**: ADR created in `docs/architecture/` if a significant choice was made
- [ ] **README is accurate** — If setup steps, commands, or env vars changed, `README.md` is updated

**API / backend changes:**

- [ ] New or modified endpoints documented in `docs/api/` (HTTP method, path, auth requirements, request/response shape, error codes)
- [ ] Removed or renamed endpoints noted as breaking changes in `docs/api/` and `CHANGELOG.md`
- [ ] New modules/services referenced in the relevant feature spec

**UI / frontend changes:**

- [ ] New or changed user-facing features have updated feature specs in `docs/features/`
- [ ] Any new route handlers or API routes are documented in `docs/api/` if they are public-facing

If any applicable item is missing, **write the documentation first, then commit**.

## Agent duties

- Read the existing spec before writing code. Unless an exception applies, if no spec exists, create one from `templates/feature-spec.template.md` and confirm scope before proceeding.
- Keep docs in step with decisions, check them against the final code, and commit them with the code.
- Never skip for "small" changes: all fixes go in the monthly log at minimum. All features get a spec folder, unless an exception applies.
- Commits reference the feature folder or fix log, and the issue. PR descriptions link the docs, note breaking changes and list the docs updated.
- Code review checks that the docs are present and accurate. Before merging, confirm the changelog covers user-facing and breaking changes.
