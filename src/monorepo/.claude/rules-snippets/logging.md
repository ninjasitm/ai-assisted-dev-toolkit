# Monorepo Logging Standards

- Format: `[ServiceOrClass]: message`, with details as separate fields, never interpolated. Every log carries its app or package name as a field, not in the prefix.
- Never log sensitive data: passwords, secrets, API keys, tokens, certificates, session cookies, card or social security numbers, health information, or personal details beyond user IDs. Mask what must appear.
- Use the shared logging package, not bare `console.log`.
- Full standard (levels, correlation IDs across apps, shared logger, examples): load the `logging` skill by ID (`.agents/skills/logging/SKILL.md`).
