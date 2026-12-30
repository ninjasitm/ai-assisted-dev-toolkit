# Logging Standards

- Format: `[ServiceOrClass]: message`, with details as separate fields, never interpolated: `logger.info("[UserService]: Fetching user", { userId })`.
- Never log sensitive data: passwords, secrets, API keys, tokens, certificates, session cookies, card or social security numbers, health information, or personal details beyond user IDs. Mask what must appear.
- Use the project's logger, not bare `console.log`.
- Full standard (levels, correlation IDs, boundaries, alerting, examples): load the `logging` skill by ID (`.agents/skills/logging/SKILL.md`).
