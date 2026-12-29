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

Required at the root: `README.md`, `AGENTS.md` (agent context), `CHANGELOG.md`, `docs/`. Optional `CONTRIBUTING.md`. In `docs/`: `architecture/` (`overview.md`, `decisions/`), `api/`, `guides/`, `specs/`, `fixes/`.

## README content

One-line description; quick start with copy-paste commands (`{{PACKAGE_MANAGER}} install`, `run dev`, `run test`), at most five; features; links to `docs/`, API reference and contributing; license ({{LICENSE_TYPE}}). Badges and UI screenshots help. Link to details instead of repeating them; no implementation detail, exhaustive configuration, unexplained jargon or assumed stack knowledge.

## Comments

- Comment why, not what.
- Public functions get JSDoc/docstrings: purpose, `@param`, `@returns` (including null cases), `@throws`, `@example`, `@see`.
- File headers state purpose, key dependencies and the design doc.
- Tags: `TODO(username)` (with ticket), `FIXME`, `HACK` (with removal condition), `NOTE`, `IMPORTANT` (e.g. ordering requirements), `DEPRECATED`, `SECURITY`.

## API endpoints

Document method and path, request body, each status with its response body, authentication and rate limits.

## ADRs

`docs/architecture/decisions/ADR-NNN-title.md`, with `# ADR-NNN: Title`, then `## Status` (Proposed, Accepted, Deprecated, Superseded by ADR-XXX), `## Context`, `## Decision`, `## Consequences` (positive, negative), `## References`. Write one for technology choices, architecture patterns, breaking changes, security decisions, significant dependency or performance approaches.

## Changelog and commits

[Keep a Changelog](https://keepachangelog.com/en/1.1.0/): `## [Unreleased]` and `## [x.y.z] - YYYY-MM-DD` with Added, Changed, Deprecated, Removed, Fixed, Security.

## Before committing

README updated if behavior changed; public APIs documented; complex logic explained; breaking changes in the CHANGELOG; usage examples for new features; error messages documented; docs match the code; examples copy-paste ready with syntax highlighting; links work; terminology consistent; screenshots current.
