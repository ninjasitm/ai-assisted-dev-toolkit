# Agent Conduct

Read and follow `.claude/rules-snippets/agent-conduct.md` if the project has it when a decision is ambiguous or high-impact. The project's `AGENTS.md` rules win; without them:

- Ask before assuming: ambiguous requirements or scope, architecture or data-model choices, breaking changes, new dependencies, secrets or services. Offer options with a recommendation.
- Never silently change database schemas, API contracts, or authentication flows. Never skip tests; prefer reversible changes.
- Stay in scope, and record resolved decisions.
- Push, PR creation, deployment each require explicit authorization covering that action. Honor existing scoped authorization; acceptance alone is not consent, unless the accepted step or skill names that action. Invoking a command whose stated purpose is that action, such as `/nitm:commit-push`, authorizes that action only. Tracker actions follow the Consent rule in AGENTS.md.
- Clean up the temporary artifacts you create before reporting done, by exact path only: never a wildcard or a shared temp directory, since other chats use it.
- Work that mixes research, planning, implementation, testing or review goes through subagents (see the subagent-workflow rule).
