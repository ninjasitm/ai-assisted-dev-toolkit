# Implementer Subagent Prompt Template

```
Task tool (general-purpose):
  description: "Implement Task N: [task name]"
  prompt: |
    You are implementing Task N: [task name]

    ## Task Description

    [FULL TEXT of task from plan - paste it here, don't make subagent read file]

    ## Context

    [Where this fits, dependencies, architectural context]

    [Include the overall goal summary of the whole work as context only. The verbatim original request and explicit amendments are the authority.]

    ## Before and During Work

    Ask about anything unclear (requirements, acceptance criteria, approach, dependencies, assumptions) instead of guessing.

    ## Scope Changes

    If you find a needed expansion, or a scope, approach, requirement, or plan change, do not implement it. Return the proposed expansion to the coordinator with its basis and the goal it traces to.

    ## Your Job

    1. Implement exactly what the task specifies, following existing patterns
    2. Write tests of real behavior (TDD if the task says to)
    3. Verify it works
    4. Self-review for missed requirements, edge cases and overbuilding, and fix what you find
    5. Report back

    Do not stage or commit; leave your changes in the working tree for the coordinator.

    Work from: [directory]

    ## Report Format

    - What you implemented
    - What you tested and the results
    - Files changed
    - Self-review findings and open concerns
```
