# Documentation reference

Read when writing one of these.

## Monthly fix log

Start a new file from `templates/monthly-fix-log.template.md` when the calendar month changes; do not append to the previous month. Use [Keep a Changelog](https://keepachangelog.com/) form. Add each fix as `## [YYYY-MM-DD] - Title`, linking any complex-fix folder and noting breaking changes. Close completed logs monthly.

## Changelog

`CHANGELOG.md` records releases, breaking changes, new features (link the feature docs) and critical fixes (link the fix docs), in [Keep a Changelog](https://keepachangelog.com/) form: `## [{{VERSION}}] - {{YYYY-MM-DD}}`, then `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, `Security`.

## Architecture decision records

Write one, from `templates/adr.template.md`, for a significant technology, design, infrastructure, security or performance decision, including monorepo structure, build system, app communication, shared packages, cross-app auth and deployment platform.

## Deprecation

Mark it in code, add the notice to the docs, write an ADR, plan the removal and update the changelog.

## When to Update the Docs App

| Trigger                       | Action in `apps/{{DOCS_APP}}/content/`           |
| ----------------------------- | ------------------------------------------------ |
| New feature shipped           | Create or update the relevant documentation page |
| API endpoint added or changed | Update the API reference page                    |
| Breaking change               | Add migration guide or update affected pages     |
| Bug fix that changes behavior | Update any page that described the old behavior  |
| New shared package public API | Add or update the package reference page         |
| UI component added            | Add usage examples page if user-facing           |
| Configuration change          | Update setup / configuration pages               |

## What Does NOT Require a Docs App Update

- Internal refactors with no behavior change
- CI/CD pipeline changes (unless they affect developer setup)
- Test-only changes
- Dependency updates with no API changes
- Content edits within `apps/{{DOCS_APP}}` itself (these are the docs)

Distill user-facing content for the docs app; do not paste internal specs or duplicate docs across apps.
