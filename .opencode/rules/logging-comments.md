# Logging & Comments

Read and follow `.claude/rules-snippets/logging-comments.md` if the project has it when writing logs or comments. Without it:

- Comment complex logic and non-obvious implementations.
- Use bracketed identifiers for logs: `[ModuleName]: message`, at the right level (error, warn, info, debug).
- Remove debug logs before committing to main branch.
