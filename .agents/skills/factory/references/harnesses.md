# Harnesses without the usual agents

Dispatch agents by name (Claude Code: Agent tool; Copilot: `agent` tool; Cursor: `.cursor/agents`; OpenCode: `.opencode/agents`). Tell each which brief to read; the brief overrides the agent's default output rules. Without parallel dispatch, run reviews one at a time.

**Codex**: no agent files; run each brief as a delegated or fresh session. **Only one session available**: you may switch roles to write (one brief, its inputs and outputs at a time; write code only as builder, in the build location), but a role switch is not independence: checks A, B, C, D, R, every lens and the approver report `BLOCKED: no independent reviewer` and hold.

Roles not in the dispatch table keep the project's usual routing. If a fallback agent is used, say so.
