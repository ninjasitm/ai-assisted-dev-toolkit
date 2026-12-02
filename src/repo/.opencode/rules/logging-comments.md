# Logging & Comments

Logging identifiers and code comment conventions.


## Key points

- Comment complex logic and non-obvious implementations.
- Use bracketed identifiers for logs: `[ModuleName]: message`.
- Remove debug logs before committing to main branch.

## Project input or bundled fallback

If `.claude/rules-snippets/logging-comments.md` exists in the current project, read and follow it instead of the primary bundled fallback below. Otherwise follow the primary bundled fallback. For each supporting input named below, use the project's file when present; otherwise use its bundled fallback. Resolve project paths from the project root. Load named skills by skill ID, not by a project-local path.

## Primary bundled fallback

- Comment complex logic and non-obvious implementations.
- Use bracketed identifiers for logs: `[ModuleName]: message`.
- Use appropriate log levels: error, warn, info, debug.
- Remove debug logs before committing to main branch.
