---
name: project-documentation
description: Standards for creating and maintaining project documentation including README files, inline comments, API documentation, and architectural decision records
version: 1.0.0
author: "AI-Assisted Development Toolkit contributors"
applies_to:
  - "**/*.md"
  - "**/README*"
  - "**/CHANGELOG*"
  - "**/docs/**"
---

# Project Documentation Standards

## Where docs live

See `AGENTS.md` for the repository structure and maintainer change loop. Keep `README.md`, `AGENTS.md`, `CHANGELOG.md` and relevant `docs/` accurate.

## README content

Keep setup and verification commands consistent with `AGENTS.md`, link to relevant documentation, and state the MIT license. This repository has no dev server.

## Comments

- Comment why, not what.
- Public functions get JSDoc/docstrings: purpose, `@param`, `@returns` (including null cases), `@throws`, `@example`, `@see`.
- File headers state purpose, key dependencies and the design doc.
- Tags: `TODO(username)` (with ticket), `FIXME`, `HACK` (with removal condition), `NOTE`, `IMPORTANT` (e.g. ordering requirements), `DEPRECATED`, `SECURITY`.

## Changelog and commits

[Keep a Changelog](https://keepachangelog.com/en/1.1.0/): `## [Unreleased]` and `## [x.y.z] - YYYY-MM-DD` with Added, Changed, Deprecated, Removed, Fixed, Security.

## Before committing

README updated if behavior changed; public APIs documented; complex logic explained; breaking changes in the CHANGELOG; usage examples for new features; error messages documented; docs match the code; examples copy-paste ready with syntax highlighting; links work; terminology consistent; screenshots current.
