---
name: project-documentation
description: Standards for creating and maintaining project documentation including README files, inline comments, API documentation, and architectural decision records
version: 1.0.0
author: "{{PROJECT_NAME}} Team"
applies_to:
  - "**/*.md"
  - "**/README*"
  - "**/CHANGELOG*"
  - "**/docs/**"
---

# Project Documentation Standards

## Where docs live

Root: `README.md`, `AGENTS.md`, `CHANGELOG.md`, `CONTRIBUTING.md`. Each app: `README.md` and `AGENTS.md`. Each package: `README.md`. `docs/`: `architecture/` (`overview.md`, `decisions/`), `api/`, `guides/`, `specs/`.

## README content

- **Root:** what the monorepo is for; quick start (`git clone {{REPO_URL}}`, `{{PACKAGE_MANAGER}} install`, `{{PACKAGE_MANAGER}} dev`, `{{PACKAGE_MANAGER}} dev --filter={{APP_NAME_1}}`); workspace table (`apps/…`, `packages/…` with purpose); links to architecture, API, contributing and each app README.
- **App:** prerequisites; install from the root; copy `.env.example` to `.env.local`; `dev` and `test` with `--filter={{APP_NAME}}`; architecture summary linking `AGENTS.md`; environment variable table (name, description, required).
- **Package** (`@{{PROJECT_NAME}}/{{PACKAGE_NAME}}`): install with `add … --filter={{YOUR_APP}}`; usage; API or props table; `build` and `test` with `--filter`. Shared packages also keep `docs/api.md`, `docs/examples/` and `CHANGELOG.md`.
- Link between app, package and root docs with relative paths.

Owners: root README platform team (major releases), app README app team (per feature), package README maintainer (per change), `AGENTS.md` AI/dev tooling, ADRs the relevant team.

## Comments

- Comment why, not what.
- Public functions get JSDoc/docstrings: purpose, `@param`, `@returns` (including null cases), `@throws`, `@example`, `@see`.
- File headers state purpose, key dependencies and the design doc.
- Tags: `TODO(username)` (with ticket), `FIXME`, `HACK` (with removal condition), `NOTE`, `IMPORTANT` (e.g. ordering requirements), `DEPRECATED`, `SECURITY`.

## API endpoints

Document method and path, request body, each status with its response body, authentication and rate limits.

## ADRs

`docs/architecture/decisions/ADR-NNN-title.md`, with `# ADR-NNN: Title`, then `## Status` (Proposed, Accepted, Deprecated, Superseded by ADR-XXX), `## Context`, `## Decision`, `## Consequences` (positive, negative, neutral), `## References`. Write one for technology choices, architecture patterns, breaking changes, security decisions, significant dependency or performance approaches.

## Changelog and commits

[Keep a Changelog](https://keepachangelog.com/en/1.1.0/): `## [Unreleased]` and `## [x.y.z] - YYYY-MM-DD` with Added, Changed, Deprecated, Removed, Fixed, Security, entries citing the PR (#PR). Commits: `type(scope): subject`, types feat, fix, docs, style, refactor, test, chore.

## Before merging

README updated if behavior changed; public APIs documented; complex logic explained; breaking changes in the CHANGELOG; usage examples for new features; error messages documented; docs match the code; examples copy-paste ready with syntax highlighting; links work; terminology consistent; screenshots current.
