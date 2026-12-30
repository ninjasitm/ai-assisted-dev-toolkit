# Documentation reference

Read when writing one of these.

## Monthly fix log

Start a new file from `templates/monthly-fix-log.template.md` when the calendar month changes; do not append to the previous month. Use [Keep a Changelog](https://keepachangelog.com/) form. Add each fix as `## [YYYY-MM-DD] - Title`, linking any complex-fix folder and noting breaking changes. Close completed logs monthly.

## Changelog

`CHANGELOG.md` records releases, breaking changes, new features (link the feature docs) and critical fixes (link the fix docs), in [Keep a Changelog](https://keepachangelog.com/) form: `## [{{VERSION}}] - {{YYYY-MM-DD}}`, then `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, `Security`.

## Architecture decision records

Write one, from `templates/adr.template.md`, for a significant technology, design, infrastructure, security or performance decision.

## Deprecation

Mark it in code, add the notice to the docs, write an ADR, plan the removal and update the changelog.
