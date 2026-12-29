# Documentation Guidelines

## Where documentation goes

Docs live with the code they describe; root `docs/` is only for monorepo-wide matters.

| What | Path |
| --- | --- |
| App feature (spec + plan) | `apps/{{APP_NAME}}/docs/features/<feature>/` |
| App fix log | `apps/{{APP_NAME}}/docs/fixes/{{YYYY-MM}}.md` |
| Complex app fix (spec + plan) | `apps/{{APP_NAME}}/docs/fixes/{{ISSUE_ID}}-{{FIX_NAME}}/` |
| Shared package | `packages/{{PACKAGE_NAME}}/docs/features/` and `docs/fixes/` |
| Factory features (run from the root) | root `docs/features/<feature>/` |
| Cross-app: architecture (ADRs), integration, deployment, tooling, guides | root `docs/` (`docs/architecture/`, `docs/integration/`, `docs/guides/`, `docs/constitution.md`) |
| API | `docs/api/` |
| Changelog | `apps/{{APP_NAME}}/CHANGELOG.md`; root `CHANGELOG.md` for monorepo-wide changes |

`<feature>` is `<KEY>-<slug>`, or `<slug>` when there is no ticket. A change in any app or package triggers its docs, not only feature work. A change a user or another app can see (route, controller, public package API, page, UI, configuration) also updates `apps/{{DOCS_APP}}/content/` in the same commit; refactors with no behavior change, test-only changes, CI changes that leave developer setup unaffected and dependency updates that leave APIs unchanged do not. When you add or change a controller, route handler or anything callable from another app or client, update both `docs/api/` and the docs app. Keep docs-app navigation in sync, update the docs of every affected consumer app, and link related docs rather than duplicating them. Before updating the docs app, read its triggers in [documentation-reference](documentation-reference.md#when-to-update-the-docs-app).

## Features

Write feature docs for new user-facing features, APIs or major services, reusable modules, significant architectural changes and ticketed work ({{ISSUE_TRACKER}}).

The [requirement-only planning exception](#requirement-only-planning-exception) takes precedence over the spec-first sequence below for `/nitm:plan`, `/nitm:tasks` and `/nitm:assign-tasks` without a specification.

**Required Files** (subject to the [requirement-only planning exception](#requirement-only-planning-exception) and the separate [supplied-task exception](#supplied-task-exception)): `spec.md` and `plan.md` in `apps/{{APP_NAME}}/docs/features/<feature>/` (root for Factory features). Otherwise create them before implementation (`/nitm:specify`, then `/nitm:plan`; templates `templates/feature-spec.template.md` and `templates/feature-plan.template.md`) and keep them current.

## Fixes

A complex fix (multi-file, several components or features, architectural change, migration or data transformation, or needing detailed root-cause analysis or significant testing) gets a folder with `spec.md` and `plan.md`. Every other fix is a section in the monthly log under `apps/{{APP_NAME}}/docs/fixes/`; **never** an individual file.

Update `CHANGELOG.md` for releases, breaking changes, new features and critical fixes.

Before adding a fix-log or changelog entry, starting a log, writing an ADR or deprecating something, read [documentation-reference](documentation-reference.md).

## Pre-Commit Documentation Gate

**⚠️ MANDATORY: Documentation MUST be written or updated BEFORE committing code. This is a hard requirement — no commit should land without the corresponding docs entry.**

### Requirement-Only Planning Exception

For `/nitm:plan` without an existing specification, preserve the original supplied requirements and acceptance criteria in `plan.md` under **Requirements Source** and **Acceptance Criteria**; do not require or create `spec.md`. `/nitm:tasks` and `/nitm:assign-tasks` consume that plan source when no specification exists; keep acceptance criteria out of the slim task checklist. This exception overrides the spec prerequisite and mandatory spec-first sequence above and in the documentation checklist only for these planning artifacts. It does not authorize implementation, replace artifact review, waive required human approvals, or change any other documentation duties. The separate implementation-command supplied-task exception remains unchanged.

### Factory Plan-Only Exception

For a Factory job on the plan-only route, when supported by the configured factory skill and selected at Intake, the job's `plan.md` carries the supplied requirements under **Requirements Source** and **Acceptance Criteria**, and no `spec.md` is written. This overrides the spec prerequisite and the spec-first sequence, here and in the checklist, only for that job's feature folder. It changes no other documentation duty, no approval gate, and not the spec route.

### Supplied-Task Exception

For changes made by the `implement`, `implement-feature` and `implement-fixes` commands only, the task supplied to the command replaces the spec and plan prerequisites. Do not create or require `spec.md` or `plan.md` (feature folders or complex fix folders) unless the user asks for them. This exception covers only the spec and plan items below and in Fixes above. Every other applicable item still applies.

### Pre-Commit Checklist

Before running `git commit`, verify ALL items that apply to your change:

**All changes:**

- [ ] **Features**: `docs/features/<feature>/spec.md` exists and reflects the current implementation
- [ ] **Features**: `docs/features/<feature>/plan.md` is updated if scope changed
- [ ] **Fixes**: Entry added to `apps/{{APP_NAME}}/docs/fixes/{{YYYY-MM}}.md` (or complex fix folder created)
- [ ] **Breaking changes**: `CHANGELOG.md` updated
- [ ] **Architectural decisions**: ADR created in `docs/architecture/` if a significant choice was made

**App changes (API routes, controllers, services):**

- [ ] New or modified endpoints documented in `docs/api/`
- [ ] Corresponding `apps/{{DOCS_APP}}/content/` page created or updated
- [ ] Removed or renamed endpoints noted as breaking changes
- [ ] New modules/services referenced in the relevant feature spec

**Frontend app changes (pages, UI features):**

- [ ] New pages, UI features and route handlers documented in the relevant feature spec under `docs/features/`
- [ ] Any public-facing features have a corresponding `apps/{{DOCS_APP}}/content/` page created or updated

**`packages/*` changes:**

- [ ] New or changed public exports documented in `docs/api/`, with the `apps/{{DOCS_APP}}/content/` page added or updated

If any applicable item is missing, **write the documentation first, then commit**.

## Agent duties

- Read the existing spec before writing code. Unless an exception applies, if no spec exists, create one from `templates/feature-spec.template.md` and confirm scope before proceeding.
- Keep docs in step with decisions, check them against the final code, and commit them with the code.
- Never skip for "small" changes: all fixes go in the monthly log at minimum. All features get a spec folder, unless an exception applies.
- Commits reference the feature folder or fix log. PR descriptions link the docs, note breaking changes and list the docs updated.
