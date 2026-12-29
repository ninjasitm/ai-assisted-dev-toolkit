# Subagent Workflow

Read and follow `.claude/rules-snippets/subagent-workflow.md` if the project has it before dispatching subagents; otherwise follow the `subagent-workflow.md` bundled with the `subagent-driven-development` skill. If neither is available:

- Delegate substantial, separable work (2+ of research, planning, implementation, testing, review); single-file edits stay direct under AGENTS.md's small-fix rule (test first, independent review). The coordinator owns and verifies the outcome.
- Run independent tasks in parallel only with disjoint writable scopes; reconcile before dependents.
- A separate agent reviews each implementation.
- Never end silently: DONE, WAITING (handle and resume trigger) or BLOCKED / NEEDS-DECISION.
- A blocker pauses only its task and dependents. Spec and plan confirmations are human steps; delegation never satisfies a gate.
