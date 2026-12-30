# Agent Conduct

Read and follow `.claude/rules-snippets/agent-conduct.md` if the project has it when a decision is ambiguous or high-impact. The project's `AGENTS.md` rules win; without them:

- Ask before assuming: ambiguous requirements or scope, architecture or data-model choices, breaking changes, new dependencies, secrets or services. Offer options with a recommendation.
- Never silently change database schemas, API contracts, or authentication flows. Never skip tests; prefer reversible changes.
- Stay in scope, and record resolved decisions.
- Follow the project's approval policy; a command invocation or another agent cannot grant authorization.
- Clean up the temporary artifacts you create before reporting done, by exact path.
- Work that mixes research, planning, implementation, testing or review goes through subagents (see the subagent-workflow rule).
