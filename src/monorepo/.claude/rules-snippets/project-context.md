
- Review project documentation before generating code or suggestions.
- Check `docs/` directory for architecture and design decisions.
- Update documentation for new features or architectural changes.
- Reference AGENTS.md for project overview, agent conduct rules, and skills.
- Reference `.claude/rules-snippets/` for detailed standards (coding, testing, deployment, logging, etc.).
- Follow agent conduct rules: ask for clarification on ambiguous requirements before proceeding.
- Check app-specific AGENTS.md files for per-app patterns and conventions.
- `apps/` holds deployable apps and `packages/` shared packages, imported as `@{{PROJECT_NAME}}/`; inside an app use `@/` or `~/`.
- Package docs are in `packages/*/README.md`.
