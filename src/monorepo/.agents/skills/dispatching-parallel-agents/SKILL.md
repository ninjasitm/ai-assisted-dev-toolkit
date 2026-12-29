---
name: dispatching-parallel-agents
description: Use when facing 2+ independent tasks that can be worked on without shared state or sequential dependencies
---

For the subagent workflow, use the project file `.claude/rules-snippets/subagent-workflow.md` when present; otherwise read the bundled [subagent-workflow.md](subagent-workflow.md). References below mean that selected input.

# Dispatching Parallel Agents

Read and follow the selected subagent workflow, Split Before Dispatch for splitting, ownership, dependencies and host fallbacks. It applies to discovery, implementation, testing and review.

**Use** for 2+ substantial implementation lanes with settled, independent inputs, or failures with separate root causes that can each be understood alone.
**Don't use** when failures may be related, you need the whole system's state, you don't yet know what's broken, or agents would share files or resources. Don't create artificial splits or force one agent per file.

## Dispatch

Give each agent a self-contained brief and launch all ready lanes together:

- **Scope:** one test file, subsystem or problem
- **Goal and context:** error messages, test names, what is known
- **Constraints:** what not to change; ask for the real cause, not longer timeouts
- **Output:** summary of root cause and changes

For implementation, pass each builder the original task requirements, exclusive writable paths, settled contracts and dependencies, and the exact focused check.

```markdown
Fix the 3 failing tests in src/agents/agent-tool-abort.test.ts: [names and messages].
These look like timing issues. Find the root cause; do not just increase timeouts.
Change only the abort implementation and these tests. Return what you found and fixed.
```

**Safe to parallelize:** Writers have disjoint writable scopes and settled inputs. A shared read-only file or settled contract does not require waiting.
**Wait:** A lane that needs another lane's unfinished output, or that writes a conflicting file or shared mutable resource, runs after that dependency is reconciled. Build the dependency graph first.

## Integrate

Read each summary, check that changes don't conflict, spot-check the code (agents can repeat the same mistake), reconcile before dispatching dependent lanes, and run the full verification once on the settled tree.
